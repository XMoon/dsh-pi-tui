/** Official in-process Host/Client recall composition; real input and history authorities,
 * scripted terminal and model endpoint. Not separate-process qualification. */
import assert from 'node:assert/strict'
import { test } from 'vitest'
import { mkdirSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { SessionId } from '@deepseek-ai/dsh-session'
import { waitFor } from '../support/remote-application-fixture.ts'
import { appendHistoryRecord, historyFilePath } from '../../src/client/history/store.ts'
import { FileHistorySearchSource } from '../../src/client/history/search.ts'
import { dshHome } from '../../src/runtime/process/diagnostics.ts'
import { testLifecycle } from '../support/temp-lifecycle.ts'
import { wireNodes } from '../support/tsp-picker-wire.ts'
import { PI_TUI_HISTORY_SEARCH_BLANK_DIRECTORY_RECALL, PI_TUI_HISTORY_SEARCH_NAMESPACE } from '../../src/runtime/remote/pi-tui-history-search-contract.ts'
import { hostEventTexts, mountedEditor, mountRemotePresentationHost, mountRemoteRunner, seedTurns } from '../support/runner-remote-presentation-fixture.ts'

test('the resumed Remote startup accepts and recalls an input while its hydration read is held', { timeout: 60_000 }, async (t) => {
  // The Remote startup resume awaits `remote.read` AFTER the terminal already
  // accepts input. Feature History PR2-A makes that window harmless for ↑/↓:
  // the ACCEPTED submission is committed to the Client process memory, and the
  // hydration commit never reseeds it from a history file — the same-text disk
  // row written by the legacy Ctrl+R writer is not a recall source.
  const life = testLifecycle({ after: t.onTestFinished })
  const mainId = 'm3-4-pr2-remote-startup-window'
  const hostPreset = 'm3-4-pr2-preset'
  const host = await mountRemotePresentationHost(life, hostPreset, { pluginManagerProfile: true })
  await host.harness.create(SessionId(mainId), { provider: 'smoke', model: 'smoke' }, { cwd: host.anchorDir })
  {
    const session = host.ctx.sessions.get(SessionId(mainId)) as unknown as {
      append(type: string, data: unknown, options?: { surfaceOp?: 'append' }): void
    }
    session.append('turn/start', { turn: 1 })
    session.append('step/start', { turn: 1, step: 1 })
    session.append('user/message', {
      id: 'u-1', role: 'user', content: [{ type: 'text', text: 'earlier remote turn' }], source: { kind: 'user' },
    }, { surfaceOp: 'append' })
    session.append('assistant/message', {
      turn: 1, step: 1,
      message: {
        id: 'a-1', role: 'assistant',
        content: [{ type: 'text', text: 'earlier remote answer' }],
        source: { kind: 'model', provider: 'smoke', model: 'smoke' },
      },
      stream: [], usage: { inputTokens: 4, outputTokens: 2 },
    }, { surfaceOp: 'append' })
    session.append('step/end', { turn: 1, step: 1 })
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  }
  let readEntered = false
  let releaseRead!: () => void
  const readGate = new Promise<void>(resolve => { releaseRead = resolve })
  let gated = false
  // Negative control: the Split Client never executes the Direct cold
  // cross-cwd recall read — at boot, at hydration, or from the settlement.
  const coldReads: string[] = []
  const realHistoryRead = FileHistorySearchSource.prototype.readSessionRecall
  FileHistorySearchSource.prototype.readSessionRecall = async function countedColdRead(
    this: FileHistorySearchSource,
    sessionId: string,
    signal?: AbortSignal,
  ) {
    coldReads.push(sessionId)
    return realHistoryRead.call(this, sessionId, signal)
  }
  life.defer(() => { FileHistorySearchSource.prototype.readSessionRecall = realHistoryRead })
  const fixture = await mountRemoteRunner(life, {
    presetId: hostPreset,
    resumeSessionId: mainId,
    host,
    productionSerializer: true,
    beforeRunnerMount: (presentation) => {
      // The legacy Ctrl+R writer's data for this exact Session already exists
      // on disk; the process recall must not import it.
      appendHistoryRecord(
        historyFilePath(dshHome(process.env), process.cwd()),
        { v: 2, content: 'disk-only client-cwd prompt', cwd: process.cwd(), ts: Date.now(), sessionId: mainId },
        undefined,
      )
      const reader = presentation.presentationReader as unknown as {
        read(sessionId: string, signal?: AbortSignal): Promise<unknown>
      }
      const real = reader.read
      reader.read = async function gatedRead(sessionId: string, signal?: AbortSignal): Promise<unknown> {
        if (gated) return real.call(reader, sessionId, signal)
        gated = true
        // The REAL read completes first (its wire round trip is exactly what
        // production awaits); the gate then holds its RESULT, so the terminal
        // keeps accepting input while the hydration continuation is pending.
        const captured = await real.call(reader, sessionId, signal)
        readEntered = true
        await readGate
        return captured
      }
    },
  })
  // Bounded readiness: a startup read that never runs fails this test instead
  // of parking it.
  await waitFor('the held startup read to be entered', () => readEntered, 20_000)
  const editor = fixture.runnerApp() as unknown as {
    getDraft(): string
    getInputHistory(): readonly string[]
  }
  const diskFile = historyFilePath(dshHome(process.env), process.cwd())
  const diskBefore = readFileSync(diskFile)
  try {
    assert.deepEqual([...editor.getInputHistory()], [],
      'a new Client process recall starts empty even though a disk row exists')

    // A REAL keyboard submission while the hydration read is still held.
    fixture.vt.sendInput('first remote prompt')
    await fixture.vt.waitForRender()
    fixture.vt.sendInput('\r')
    await waitFor('the accepted input is recalled from the process memory', () =>
      [...editor.getInputHistory()].includes('first remote prompt'), 20_000)
    assert.ok(readFileSync(diskFile).equals(diskBefore),
      'the Remote submission wrote no Client history file (Feature History PR2-B)')

    // Release the official read: the hydration commits the transcript and must
    // NOT reseed or clear the recall list.
    releaseRead()
    await waitFor('the resumed hydration committed the transcript', () =>
      fixture.vt.getViewport().join('').includes('earlier remote answer'), 20_000)
    // PR2-C: the resumed hydration schedules the Host recall seed of THIS
    // Session. The local acceptance stays first; the accepted remote turn is
    // merged from the official Host corpus (never from a Client history file).
    await waitFor('the Host seed commits the resumed Session recall', () =>
      [...editor.getInputHistory()].includes('earlier remote turn'), 20_000)
    assert.deepEqual([...editor.getInputHistory()], ['first remote prompt', 'earlier remote turn'],
      'local accepted input first, then the Host seed; no Client file row')
    assert.deepEqual(coldReads, [], 'the Split Client never runs the Direct cold cross-cwd recall read')

    // The REAL ↑ sink recalls the acceptance-boundary input.
    fixture.vt.sendInput('\x1b[A')
    await waitFor('the real ↑ sink recalls the accepted input', () =>
      editor.getDraft() === 'first remote prompt', 5_000)
  } finally {
    releaseRead()
    FileHistorySearchSource.prototype.readSessionRecall = realHistoryRead
    await fixture.dispose()
  }
})

test('a resumed Remote Session recalls current Host and locally accepted inputs, never legacy disk rows', { timeout: 60_000 }, async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const mainId = 'm3-4-r11-process-pitui'
  const otherId = 'm3-4-r11-process-pitui-b'
  const presetId = 'm3-4-r11-process-pitui-preset'
  const host = await mountRemotePresentationHost(life, presetId, { pluginManagerProfile: true })
  await host.harness.create(SessionId(mainId), { provider: 'smoke', model: 'smoke' }, { cwd: host.anchorDir })
  await host.harness.create(SessionId(otherId), { provider: 'smoke', model: 'smoke' }, { cwd: host.anchorDir })
  const appendOf = (id: string) => host.ctx.sessions.get(SessionId(id)) as unknown as {
    append(type: string, data: unknown, options?: { surfaceOp?: 'append' }): void
    snapshotEvents(): Array<{ type: string; data: unknown }>
  }
  seedTurns(appendOf(mainId), 1, 1, 'resume')
  seedTurns(appendOf(otherId), 1, 1, 'switch')
  // The OLD cold-seed data: rows for the SAME Session in two cwds. A resumed
  // Session used to import these; the process recall must not.
  const currentFile = historyFilePath(host.workRoot, host.anchorDir)
  mkdirSync(dirname(currentFile), { recursive: true })
  appendHistoryRecord(currentFile, { v: 2, content: 'current cwd disk row', cwd: host.anchorDir, ts: 10, sessionId: mainId }, undefined)
  const otherFile = historyFilePath(host.workRoot, '/client-other-cwd')
  mkdirSync(dirname(otherFile), { recursive: true })
  appendHistoryRecord(otherFile, { v: 2, content: 'other cwd disk row', cwd: '/client-other-cwd', ts: 20, sessionId: mainId }, undefined)
  const coldReads: string[] = []
  const realHistoryRead = FileHistorySearchSource.prototype.readSessionRecall
  FileHistorySearchSource.prototype.readSessionRecall = async function countedColdRead(
    this: FileHistorySearchSource,
    sessionId: string,
    signal?: AbortSignal,
  ) {
    coldReads.push(sessionId)
    return realHistoryRead.call(this, sessionId, signal)
  }
  life.defer(() => { FileHistorySearchSource.prototype.readSessionRecall = realHistoryRead })
  const seeds: string[] = []
  const fixture = await mountRemoteRunner(life, {
    presetId, resumeSessionId: mainId, host, productionSerializer: true,
    beforeRunnerMount: presentation => {
      const port = presentation.historySearch as unknown as {
        readSessionRecall(request: { readonly sessionId: string }, signal: AbortSignal): Promise<unknown>
      }
      const original = port.readSessionRecall
      port.readSessionRecall = async function (request, signal) {
        const answer = await original.call(this, request, signal)
        if ((answer as { kind?: string }).kind === 'ready') seeds.push(request.sessionId)
        return answer
      }
      life.defer(() => { port.readSessionRecall = original })
    },
  })
  const editor = fixture.runnerApp() as unknown as {
    setDraft(text: string): void
    submitDraft(): void
    getDraft(): string
    getInputHistory(): readonly string[]
  }
  const viewport = (): string => fixture.vt.getViewport().join('\n')
  const userRowsFor = (sessionId: string, text: string): number => appendOf(sessionId).snapshotEvents()
    .filter(event => event.type === 'user/message' && JSON.stringify(event.data).includes(text)).length
  try {
    await waitFor('the resumed Session hydrated', () => viewport().includes('resume answer 1'), 20_000)
    await waitFor('the Host seed commits the resumed Session recall', () =>
      [...editor.getInputHistory()].includes('resume prompt 1'), 20_000)
    assert.deepEqual([...editor.getInputHistory()], ['resume prompt 1'],
      'the resumed Session seeds ITS OWN accepted Host history, never a Client file row')
    assert.deepEqual(coldReads, [], 'the Split Client never runs the Direct cold cross-cwd recall read')

    // The official Host seed reaches the REAL ↑ sink before any local entry.
    fixture.vt.sendInput('\x1b[A')
    await waitFor('↑ recalls the Host-seeded row', () => editor.getDraft() === 'resume prompt 1', 5_000)
    fixture.vt.sendInput('\x1b[B')
    await waitFor('↓ returns to the empty bookmarked draft', () => editor.getDraft() === '', 5_000)

    // A REAL keyboard submission into the resumed Session (the production
    // admission/writer path, never a store seed).
    const submitted = 'live process prompt'
    fixture.vt.sendInput(submitted)
    await fixture.vt.waitForRender()
    fixture.vt.sendInput('\r')
    await waitFor('the accepted input is recalled from the process memory', () =>
      [...editor.getInputHistory()].includes(submitted), 20_000)
    assert.equal(editor.getDraft(), '', 'the accepted commit cleared the composer')

    await waitFor('the accepted prompt reaches the Host durable log', () =>
      userRowsFor(mainId, submitted) === 1, 20_000)
    // ↑ recalls the text into the composer and NEVER submits it.
    fixture.vt.sendInput('\x1b[A')
    await waitFor('↑ recalls the process input', () => editor.getDraft() === submitted, 5_000)
    assert.equal(userRowsFor(mainId, submitted), 1, 'a recalled draft is never submitted by ↑')
    fixture.vt.sendInput('\x1b[B')
    await waitFor('↓ restores the empty draft before the carrier rollover', () => editor.getDraft() === '', 5_000)

    // DECISIVE source → sink chain: the accepted submission is durable in the
    // Host with an official request correlation; a reconnect DISCARDS the local
    // copy and re-seeds the SAME text through the private Host recall read.
    const acceptedRpcId = appendOf(mainId).snapshotEvents()
      .flatMap(event => event.type === 'agent/inbox/spliced'
        ? ((event.data as { inserted?: Array<{ source?: { rpcId?: string } }> }).inserted ?? [])
        : [])
      .map(message => message.source?.rpcId)
      .filter((rpcId): rpcId is string => typeof rpcId === 'string' && rpcId !== '')
      .at(-1)
    assert.equal(typeof acceptedRpcId, 'string', 'the accepted Host occurrence carries the official rpcId')
    const connection = fixture.aggregate.wire.client.connection as unknown as { reconnect(): void }
    const facts = fixture.override.presentation.sessionFacts
    const tokenA = facts.captureTransportToken(mainId)
    assert.ok(facts.isTransportTokenCurrent(mainId, tokenA))
    const seedsBeforeA = seeds.length
    connection.reconnect()
    await waitFor('the reconnect re-seeds the accepted input from the Host', () =>
      !facts.isTransportTokenCurrent(mainId, tokenA)
      && seeds.slice(seedsBeforeA).includes(mainId)
      && [...editor.getInputHistory()].includes(submitted), 20_000)
    assert.deepEqual([...editor.getInputHistory()], [submitted, 'resume prompt 1'],
      'the local copy was discarded; the Host seed supplies the accepted occurrence once, newest first')
    fixture.vt.sendInput('\x1b[A')
    await waitFor('↑ recalls the re-seeded Host occurrence', () => editor.getDraft() === submitted, 5_000)
    fixture.vt.sendInput('\x1b[B')
    await waitFor('↓ returns to the empty bookmarked draft', () => editor.getDraft() === '', 5_000)

    // A real Session switch through the mounted command registry: the process
    // list survives, and the outgoing draft/bookmark is not restored into the
    // new Session.
    editor.setDraft(`/resume ${otherId}`)
    editor.submitDraft()
    await waitFor('Session B hydrated', () => viewport().includes('switch answer 1'), 20_000)
    await waitFor('Session B Host seed replaces A\'s scope', () =>
      [...editor.getInputHistory()].includes('switch prompt 1'), 20_000)
    const afterSwitch = [...editor.getInputHistory()]
    assert.deepEqual(afterSwitch, ['switch prompt 1'],
      'after publication only B\'s local/Host scope remains: A\'s list and the sessionless switch command are not imported')
    assert.equal(afterSwitch.includes(submitted), false, 'A input never paints in B')
    assert.equal(afterSwitch.includes(`/resume ${otherId}`), false, 'a sessionless command is not imported into B')
    assert.equal(afterSwitch.includes('current cwd disk row'), false, 'no disk row ever joins the list')
    assert.equal(afterSwitch.includes('other cwd disk row'), false, 'no other-cwd disk row either')
    assert.equal(editor.getDraft(), '', 'no old draft is restored into the new Session')

    // A reconnect on Session B is a NEW carrier: B's scope clears and re-seeds
    // from the SAME trusted Host history, never from A and never from a file.
    const tokenB = facts.captureTransportToken(otherId)
    assert.ok(facts.isTransportTokenCurrent(otherId, tokenB))
    const seedsBeforeB = seeds.length
    connection.reconnect()
    await waitFor('the reconnect re-hydrated Session B', () => viewport().includes('switch answer 1'), 20_000)
    await waitFor('the new carrier re-seeds the same Session', () =>
      !facts.isTransportTokenCurrent(otherId, tokenB)
      && seeds.slice(seedsBeforeB).includes(otherId)
      && [...editor.getInputHistory()].includes('switch prompt 1'), 20_000)
    assert.deepEqual([...editor.getInputHistory()], afterSwitch,
      'a reconnect on the SAME Session re-seeds the same trusted Host history')
    fixture.vt.sendInput('\x1b[A')
    await waitFor('↑ still recalls B\'s accepted input after the reconnect', () =>
      editor.getDraft() === 'switch prompt 1', 5_000)
    assert.deepEqual(coldReads, [], 'no reconnect path reads a history file for recall')
  } finally {
    FileHistorySearchSource.prototype.readSessionRecall = realHistoryRead
    await fixture.dispose()
  }
})

test('the mounted Client namespace carries the recall descriptor end-to-end with official correlation', { timeout: 60_000 }, async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const mainId = 'm3-4-pr2c-l5-recall'
  const presetId = 'm3-4-pr2c-l5-recall-preset'
  const host = await mountRemotePresentationHost(life, presetId, { pluginManagerProfile: true })
  await host.harness.create(SessionId(mainId), { provider: 'smoke', model: 'smoke' }, { cwd: host.anchorDir })
  const fixture = await mountRemoteRunner(life, { presetId, resumeSessionId: mainId, host, productionSerializer: true })
  const namespace = (fixture.aggregate.wire.client.remote as unknown as {
    readonly piTuiHistorySearch: {
      readSessionRecall(
        request: { readonly sessionId: string },
        signal?: AbortSignal,
      ): Promise<{ readonly ok: boolean; readonly value?: unknown; readonly error?: unknown }>
    }
  }).piTuiHistorySearch
  try {
    await waitFor('the resumed Session hydrated', () => fixture.vt.getViewport().join('').length > 0, 20_000)
    // ONE official Host admission carrying the real requestId the Client sent.
    await host.ctx.sessionController.prompt({
      requestId: 'req-l5-recall' as never,
      sessionId: SessionId(mainId),
      mode: 'queue',
      content: [{ type: 'text', text: 'l5 recall official correlation' }] as never,
    }, new AbortController().signal)
    let answer: { readonly ok: boolean; readonly value?: unknown; readonly error?: unknown } | undefined
    const started = Date.now()
    while (Date.now() - started < 20_000) {
      answer = await namespace.readSessionRecall({ sessionId: mainId })
      if (answer.ok && (answer.value as { kind?: string }).kind === 'ready') break
      await new Promise(resolve => setTimeout(resolve, 25))
    }
    assert.equal(answer?.ok, true, `the real Client wire must answer: ${JSON.stringify(answer?.error)}`)
    const value = answer?.value as {
      kind: string
      sessionId: string
      items: Array<{ messageId: string; rpcId?: string; text: string }>
    }
    assert.equal(value.kind, 'ready', JSON.stringify(value))
    assert.equal(value.sessionId, mainId)
    assert.deepEqual(value.items.map(item => [item.text, item.rpcId]), [
      ['l5 recall official correlation', 'req-l5-recall'],
    ], 'the mounted Client namespace carries the exact official rpcId and original text')
  } finally {
    await fixture.dispose()
  }
})

test('a Host seed for A released after B publication never appends A to the current scope', { timeout: 60_000 }, async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const mainId = 'm3-4-pr2c-late-seed-a'
  const otherId = 'm3-4-pr2c-late-seed-b'
  const presetId = 'm3-4-pr2c-late-seed-preset'
  const host = await mountRemotePresentationHost(life, presetId, { pluginManagerProfile: true })
  await host.harness.create(SessionId(mainId), { provider: 'smoke', model: 'smoke' }, { cwd: host.anchorDir })
  await host.harness.create(SessionId(otherId), { provider: 'smoke', model: 'smoke' }, { cwd: host.anchorDir })
  const appendOf = (id: string) => host.ctx.sessions.get(SessionId(id)) as unknown as {
    append(type: string, data: unknown, options?: { surfaceOp?: 'append' }): void
  }
  seedTurns(appendOf(mainId), 1, 1, 'late-a')
  seedTurns(appendOf(otherId), 1, 1, 'late-b')
  let seedReadEntered = false
  let seedReadReturned = false
  let releaseSeed!: () => void
  const seedGate = new Promise<void>(resolve => { releaseSeed = resolve })
  const fixture = await mountRemoteRunner(life, {
    presetId,
    resumeSessionId: mainId,
    host,
    productionSerializer: true,
    beforeRunnerMount: (presentation) => {
      const port = presentation.historySearch as unknown as {
        readSessionRecall(request: { readonly sessionId: string }, signal: AbortSignal): Promise<unknown>
      }
      const real = port.readSessionRecall
      port.readSessionRecall = async function heldSeed(
        this: unknown,
        request: { readonly sessionId: string },
        signal: AbortSignal,
      ): Promise<unknown> {
        const answer = await real.call(this, request, signal)
        if (request.sessionId !== mainId) return answer
        seedReadEntered = true
        await seedGate
        seedReadReturned = true
        return answer
      }
    },
  })
  const editor = fixture.runnerApp() as unknown as {
    setDraft(text: string): void
    submitDraft(): void
    getInputHistory(): readonly string[]
  }
  try {
    await waitFor('A\'s seed read is held', () => seedReadEntered, 20_000)
    assert.deepEqual([...editor.getInputHistory()], [], 'the held read is not visible yet')

    // A REAL publication A → B. B's own seed commits while A's answer is held.
    editor.setDraft(`/resume ${otherId}`)
    editor.submitDraft()
    await waitFor('B\'s Host seed commits', () =>
      [...editor.getInputHistory()].includes('late-b prompt 1'), 20_000)
    assert.deepEqual([...editor.getInputHistory()], ['late-b prompt 1'])

    // Release the OLD carrier/Session answer. It must not append A's rows.
    releaseSeed()
    await waitFor('the captured A response returned', () => seedReadReturned, 10_000)
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.deepEqual([...editor.getInputHistory()], ['late-b prompt 1'],
      'a late A seed cannot mutate the current B scope')
    assert.equal([...editor.getInputHistory()].includes('late-a prompt 1'), false)
  } finally {
    releaseSeed()
    await fixture.dispose()
  }
})

test('an unavailable recall read leaves the current local recall intact', { timeout: 60_000 }, async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const mainId = 'm3-4-pr2c-unavailable-recall'
  const presetId = 'm3-4-pr2c-unavailable-recall-preset'
  const host = await mountRemotePresentationHost(life, presetId, { pluginManagerProfile: true })
  await host.harness.create(SessionId(mainId), { provider: 'smoke', model: 'smoke' }, { cwd: host.anchorDir })
  seedTurns(host.ctx.sessions.get(SessionId(mainId)) as unknown as {
    append(type: string, data: unknown, options?: { surfaceOp?: 'append' }): void
  }, 1, 1, 'unavailable')
  const fixture = await mountRemoteRunner(life, {
    presetId,
    resumeSessionId: mainId,
    host,
    productionSerializer: true,
    beforeRunnerMount: (presentation) => {
      const port = presentation.historySearch as unknown as {
        readSessionRecall(request: { readonly sessionId: string }, signal: AbortSignal): Promise<unknown>
      }
      port.readSessionRecall = async () => ({ kind: 'unavailable', reason: 'service-missing' })
    },
  })
  const editor = fixture.runnerApp() as unknown as {
    getDraft(): string
    getInputHistory(): readonly string[]
  }
  try {
    await waitFor('the resumed Session hydrated', () => fixture.vt.getViewport().join('').length > 0, 20_000)
    const submitted = 'local survives an unavailable seed'
    fixture.vt.sendInput(submitted)
    await fixture.vt.waitForRender()
    fixture.vt.sendInput('\r')
    await waitFor('the local accepted input is recalled despite the unavailable seed', () =>
      [...editor.getInputHistory()].includes(submitted), 20_000)
    assert.deepEqual([...editor.getInputHistory()], [submitted],
      'the unavailable Host read contributes nothing and never clears the local list')
    fixture.vt.sendInput('\x1b[A')
    await waitFor('↑ recalls the local input', () => editor.getDraft() === submitted, 5_000)
  } finally {
    await fixture.dispose()
  }
})

test('a carrier rollover retires the outgoing recall mirror before an unavailable new seed', { timeout: 60_000 }, async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const mainId = 'm3-4-pr2c-rollover-clear'
  const presetId = 'm3-4-pr2c-rollover-clear-preset'
  const host = await mountRemotePresentationHost(life, presetId, { pluginManagerProfile: true })
  await host.harness.create(SessionId(mainId), { provider: 'smoke', model: 'smoke' }, { cwd: host.anchorDir })
  seedTurns(host.ctx.sessions.get(SessionId(mainId)) as unknown as {
    append(type: string, data: unknown, options?: { surfaceOp?: 'append' }): void
  }, 1, 1, 'rollover')
  let unavailable = false
  let unavailableReads = 0
  let recallPort: {
    readSessionRecall(request: { readonly sessionId: string }, signal: AbortSignal): Promise<unknown>
  } | undefined
  const fixture = await mountRemoteRunner(life, {
    presetId,
    resumeSessionId: mainId,
    host,
    productionSerializer: true,
    beforeRunnerMount: (presentation) => {
      const port = presentation.historySearch as unknown as NonNullable<typeof recallPort>
      const real = port.readSessionRecall
      recallPort = port
      port.readSessionRecall = async function heldScope(
        this: unknown,
        request: { readonly sessionId: string },
        signal: AbortSignal,
      ): Promise<unknown> {
        if (unavailable) {
          unavailableReads += 1
          return { kind: 'unavailable', reason: 'service-missing' }
        }
        return await real.call(this, request, signal)
      }
    },
  })
  const editor = fixture.runnerApp() as unknown as {
    getDraft(): string
    getInputHistory(): readonly string[]
  }
  const viewport = (): string => fixture.vt.getViewport().join('\n')
  try {
    await waitFor('the original carrier seeded its Session', () =>
      [...editor.getInputHistory()].includes('rollover prompt 1'), 20_000)
    fixture.vt.sendInput('\x1b[A')
    await waitFor('the original mirror recalls its Host row', () =>
      editor.getDraft() === 'rollover prompt 1', 5_000)
    fixture.vt.sendInput('\x1b[B')
    await waitFor('the original browse returns to the empty draft', () => editor.getDraft() === '', 5_000)

    // The NEW carrier's read is unavailable: the root scope clears at the
    // generation/init boundary, and the mounted editor must follow at once.
    assert.ok(recallPort !== undefined)
    unavailable = true
    const connection = fixture.aggregate.wire.client.connection as unknown as { reconnect(): void }
    connection.reconnect()
    await waitFor('the replacement carrier actually reads the unavailable seed and clears the root', () => unavailableReads > 0 && editor.getInputHistory().length === 0, 20_000)
    await waitFor('the replacement carrier re-hydrated the Session', () =>
      viewport().includes('rollover answer 1'), 20_000)
    fixture.vt.sendInput('\x1b[A')
    const marker = 'new carrier draft'
    fixture.vt.sendInput(marker)
    await waitFor('the old row was not recalled into the new draft', () => editor.getDraft() === marker, 5_000)
    assert.deepEqual([...editor.getInputHistory()], [])
  } finally {
    await fixture.dispose()
  }
})

test('a resumed Remote TSP composer recalls current Host and locally accepted inputs, never legacy disk rows', { timeout: 60_000 }, async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const mainId = 'm3-4-r11-process-tsp'
  const presetId = 'm3-4-r11-process-tsp-preset'
  const host = await mountRemotePresentationHost(life, presetId, { pluginManagerProfile: true })
  await host.harness.create(SessionId(mainId), { provider: 'smoke', model: 'smoke' }, { cwd: host.anchorDir })
  const otherId = 'm3-4-r11-process-tsp-b'
  const otherCwd = `${host.anchorDir}-b`
  mkdirSync(otherCwd, { recursive: true })
  await host.harness.create(SessionId(otherId), { provider: 'smoke', model: 'smoke' }, { cwd: otherCwd })
  const appendOf = (id: string) => host.ctx.sessions.get(SessionId(id)) as unknown as {
    append(type: string, data: unknown, options?: { surfaceOp?: 'append' }): void
    snapshotEvents(): Array<{ type: string; data: unknown }>
  }
  // Session A is deliberately assistant-only: the fresh-composer ↑ negative
  // below needs a resumed scope with NO eligible Host seed row.
  appendOf(mainId).append('turn/start', { turn: 1 })
  appendOf(mainId).append('step/start', { turn: 1, step: 1 })
  appendOf(mainId).append('assistant/message', {
    turn: 1,
    step: 1,
    message: {
      id: 'a-tsp-resume-1', role: 'assistant',
      content: [{ type: 'text', text: 'tsp-resume answer 1' }],
      source: { kind: 'model', provider: 'smoke', model: 'smoke' },
    },
    stream: [],
    usage: { inputTokens: 1, outputTokens: 1 },
  }, { surfaceOp: 'append' })
  appendOf(mainId).append('step/end', { turn: 1, step: 1 })
  appendOf(mainId).append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  seedTurns(appendOf(otherId), 1, 1, 'tsp-b')
  const currentFile = historyFilePath(host.workRoot, host.anchorDir)
  mkdirSync(dirname(currentFile), { recursive: true })
  appendHistoryRecord(currentFile, { v: 2, content: 'current cwd disk row', cwd: host.anchorDir, ts: 10, sessionId: mainId }, undefined)
  const otherFile = historyFilePath(host.workRoot, '/client-other-cwd')
  mkdirSync(dirname(otherFile), { recursive: true })
  appendHistoryRecord(otherFile, { v: 2, content: 'other cwd disk row', cwd: '/client-other-cwd', ts: 20, sessionId: mainId }, undefined)
  const coldReads: string[] = []
  const realHistoryRead = FileHistorySearchSource.prototype.readSessionRecall
  FileHistorySearchSource.prototype.readSessionRecall = async function countedColdRead(
    this: FileHistorySearchSource,
    sessionId: string,
    signal?: AbortSignal,
  ) {
    coldReads.push(sessionId)
    return realHistoryRead.call(this, sessionId, signal)
  }
  life.defer(() => { FileHistorySearchSource.prototype.readSessionRecall = realHistoryRead })
  const fixture = await mountRemoteRunner(life, {
    presetId,
    resumeSessionId: mainId,
    host,
    renderer: 'tsp',
    sessionBrowser: true,
    productionSerializer: true,
  })
  const pane = fixture.pane
  assert.ok(pane, 'the Remote TSP pane must be mounted')
  const composerText = (): string => {
    const node = wireNodes({ frames: () => pane.frames() }).find(candidate => candidate.id === 'dock.composer')
    return typeof node?.p.text === 'string' ? node.p.text : ''
  }
  /** The exact official Host user texts (never a substring match: a disk-seeded
   * composer draft would append to the typed marker and must be caught). */
  const hostTextsOf = (id: string): string[] => appendOf(id).snapshotEvents()
    .filter(event => event.type === 'user/message')
    .map(event => {
      const data = event.data as { content?: Array<{ type?: string; text?: string }> }
      return (data.content ?? [])
        .filter(part => part.type === 'text')
        .map(part => part.text ?? '')
        .join('')
    })
  try {
    await waitFor('the TSP composer is painted', () =>
      wireNodes({ frames: () => pane.frames() }).some(candidate => candidate.id === 'dock.composer'), 20_000)
    assert.equal(composerText(), '', 'a new process recall paints no recalled draft')
    assert.deepEqual(coldReads, [], 'the Split Client never runs the Direct cold cross-cwd recall read')

    // DECISIVE fresh-draft negative: the isolated launch-cwd files already hold
    // disk rows. A real TSP ↑ on the empty composer must be a no-op; the typed
    // marker then reaches the Host EXACTLY as typed. A disk-seeded list would
    // have appended the disk row to this draft.
    const submitted = 'tsp live process prompt'
    pane.input.type('\x1b[A')
    pane.input.type(submitted)
    await waitFor('the composer carries the typed draft after ↑', () => composerText() === submitted, 5_000)
    pane.input.type('\r')
    await waitFor('the accepted TSP input is the EXACT typed text', () =>
      hostTextsOf(mainId).filter(text => text === submitted).length === 1, 20_000)
    assert.equal(hostTextsOf(mainId).filter(text => text === submitted).length, 1,
      'a disk-only ↑ seed would have appended to the typed marker')
    // The accepted settle clears the composer; ↑ then recalls the same text.
    await waitFor('the accepted commit cleared the TSP composer', () => composerText() === '', 5_000)
    pane.input.type('\x1b[A')
    await waitFor('the TSP ↑ recalls the process input', () => composerText() === submitted, 5_000)
    assert.equal(hostTextsOf(mainId).filter(text => text === submitted).length, 1,
      'a recalled draft is never submitted by ↑')

    // ↓ returns from the recalled row to the bookmarked empty draft (real key
    // sink), so the switch command starts from a genuinely empty composer.
    pane.input.type('\x1b[B')
    await waitFor('↓ returns to the empty bookmarked draft', () => composerText() === '', 5_000)
    // A REAL owner publication A → B (different cwd) through the TSP key sink.
    // The process snapshot survives, while the outgoing draft/bookmark is not
    // restored into B.
    pane.input.type(`/sessions ${otherId}\r`)
    await waitFor('the TSP Session Browser opened', () =>
      JSON.stringify(pane.frames()).includes('session-browser-picker'), 20_000)
    pane.input.type('\r')
    await waitFor('Session B authoritative baseline is painted', () =>
      JSON.stringify(pane.frames()).includes('tsp-b answer 1'), 20_000)
    assert.equal(composerText(), '', 'the owner publication restores no old draft/bookmark into B')
    // PR2-C: A's local input and the sessionless switch command are NOT
    // imported; B seeds its OWN accepted Host history after the publication.
    // The real TSP key sink reaches B's own seeded row; ↓ returns to the empty
    // bookmarked draft. Repeated ↑ stays on that ONE row: A's marker and the
    // sessionless switch command are not in B's scope.
    pane.input.type('\x1b[A')
    await waitFor('↑ after the publication recalls B\'s own Host seed', () =>
      composerText() === 'tsp-b prompt 1', 20_000)
    pane.input.type('\x1b[A')
    pane.input.type('\x1b[A')
    await waitFor('repeated ↑ never reaches an imported A row', () => composerText() === 'tsp-b prompt 1', 5_000)
    pane.input.type('\x1b[B')
    await waitFor('↓ returns to the empty bookmarked draft', () => composerText() === '', 5_000)
    await waitFor('the old Session A input never reaches Session B', () =>
      hostTextsOf(otherId).filter(text => text === submitted).length === 0, 5_000)
    assert.equal(hostTextsOf(otherId).filter(text => text === submitted).length, 0,
      'the old Session A input never leaks into Session B')
    assert.deepEqual(coldReads, [], 'no hydration path read a history file for recall')
  } finally {
    FileHistorySearchSource.prototype.readSessionRecall = realHistoryRead
    await fixture.dispose()
  }
})

test('Remote A: Ctrl+R reads the Host accepted history, leaves the legacy JSONL untouched and never seeds the process recall', { timeout: 60_000 }, async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const mainId = 'm3-4-r11-remote-ctrlr'
  const presetId = 'm3-4-r11-remote-ctrlr-preset'
  const host = await mountRemotePresentationHost(life, presetId, { pluginManagerProfile: true })
  const agent = await host.harness.create(SessionId(mainId), { provider: 'smoke', model: 'smoke' }, { cwd: host.anchorDir })
  const currentFile = historyFilePath(host.workRoot, host.anchorDir)
  const historyDirectory = dirname(currentFile)
  mkdirSync(historyDirectory, { recursive: true })
  const sentinel = 'legacy jsonl sentinel never a remote ctrl r row'
  appendHistoryRecord(currentFile, {
    v: 2, content: sentinel, cwd: host.anchorDir, ts: 10, sessionId: mainId,
  }, undefined)
  const sentinelBytes = readFileSync(currentFile)
  const sentinelStat = statSync(currentFile)
  const filesBefore = readdirSync(historyDirectory).sort()
  const fixture = await mountRemoteRunner(life, {
    presetId,
    resumeSessionId: mainId,
    host,
    productionSerializer: true,
  })
  const edited = fixture.runnerApp() as unknown as {
    getDraft(): string
    getInputHistory(): readonly string[]
    historySearchSource?: unknown
    historySearchRead?: unknown
    captureHistoryScope?: () => unknown
  }
  const viewport = (): string => fixture.vt.getViewport().join('\n')
  const hostUserTexts = (): string[] => {
    const session = host.ctx.sessions.get(SessionId(mainId)) as unknown as {
      snapshotEvents(): Array<{ type: string; data: unknown }>
    }
    return session.snapshotEvents()
      .filter(event => event.type === 'user/message')
      .map(event => {
        const data = event.data as { content?: Array<{ type?: string; text?: string }> }
        return (data.content ?? [])
          .filter(part => part.type === 'text')
          .map(part => part.text ?? '')
          .join('')
      })
  }
  const historyResultLines = (): string[] => {
    const lines = fixture.vt.getViewport()
    const start = lines.findIndex(line => line.includes('Results ·') || line.includes('No matches'))
    if (start < 0) return []
    const end = lines.findIndex((line, index) => index > start && line.trimStart().startsWith('Preview'))
    return lines.slice(start + 1, end < 0 ? undefined : end)
  }
  const remoteView = (): {
    query: string
    status: string
    rows: readonly unknown[]
    body: { kind: string }
  } | undefined => (edited as unknown as {
    historyPanel?: { remote?: { view(): { query: string; status: string; rows: readonly unknown[]; body: { kind: string } } } }
  }).historyPanel?.remote?.view()
  const assertLegacyFileUntouched = (): void => {
    assert.ok(readFileSync(currentFile).equals(sentinelBytes), 'the legacy JSONL bytes changed')
    const after = statSync(currentFile)
    assert.equal(after.ino, sentinelStat.ino, 'the legacy JSONL inode was replaced')
    assert.equal(after.mtimeMs, sentinelStat.mtimeMs, 'the legacy JSONL was rewritten')
    assert.deepEqual(readdirSync(historyDirectory).sort(), filesBefore,
      'the Remote Client created or removed a user-history file')
  }
  try {
    assert.equal((edited as unknown as { historySearchSource?: unknown }).historySearchSource, undefined,
      'the Remote Client constructs no Client-local file source')
    assert.deepEqual([...edited.getInputHistory()], [],
      'the resumed Split Client starts with an empty process recall')

    const marker = 'host accepted ctrl r remote'
    fixture.vt.sendInput(marker)
    await fixture.vt.waitForRender()
    fixture.vt.sendInput('\r')
    await waitFor('the accepted prompt is recalled from the process memory', () =>
      [...edited.getInputHistory()].includes(marker), 20_000)
    await waitFor('the accepted marker reached the official Host log', () =>
      hostUserTexts().filter(text => text === marker).length === 1, 20_000)
    const hostSubmitsBefore = hostUserTexts()
    assertLegacyFileUntouched()
    const memoryBefore = [...edited.getInputHistory()]

    // The Remote seat reads the Host accepted row through the private service:
    // the legacy JSONL sentinel is absent and the real accepted prompt restores.
    fixture.vt.sendInput('\x12')
    await waitFor('the Remote History seat opened', () => viewport().includes('Input History'), 15_000)
    fixture.vt.sendInput('host accepted ctrl r remote')
    await waitFor('the filtered Host query and its exact body committed', () => {
      const view = remoteView()
      return view?.query === 'host accepted ctrl r remote' && view.status === 'ready' && view.body.kind === 'ready'
    }, 20_000)
    await fixture.vt.waitForRender()
    assert.ok(historyResultLines().some(line => line.includes(marker)),
      'the Host accepted marker is the committed result row')
    assert.ok(!historyResultLines().some(line => line.includes(sentinel)),
      'the legacy JSONL sentinel is not a Host result')
    await waitFor('the exact Host body is ready for the action bar', () =>
      !viewport().includes('Loading full text'), 20_000)
    fixture.vt.sendInput('\r')
    await fixture.vt.waitForRender()
    assert.equal(edited.getDraft(), marker, 'Ctrl+R restores the exact Host accepted text into the editor')
    assert.ok(!viewport().includes('Input History'), 'the seat closed on the real accept boundary')
    assert.deepEqual(hostUserTexts(), hostSubmitsBefore,
      'restoring the accepted prompt from Ctrl+R dispatches no submission')
    assert.deepEqual([...edited.getInputHistory()], memoryBefore,
      'Ctrl+R restore never changes the process recall')
    assertLegacyFileUntouched()
    // The restore itself never submitted. A LATER Enter is the one submit.
    const afterAcceptCount = hostUserTexts().length
    fixture.vt.sendInput('\r')
    await waitFor('the deliberate second Enter submits the restored text', () =>
      hostUserTexts().length === afterAcceptCount + 1, 20_000)
    assert.equal(edited.getDraft(), '', 'the submit clears the restored draft')
    const hostSubmitsAfterAccept = hostUserTexts()

    // A JSONL-only row is NOT a Remote Ctrl+R result; the seat answers the
    // authoritative empty Host page (No matches), never a legacy-file fallback.
    fixture.vt.sendInput('\x12')
    await waitFor('the Remote History seat reopened for the sentinel query', () =>
      viewport().includes('Input History'), 15_000)
    fixture.vt.sendInput('legacy jsonl sentinel')
    await waitFor('the Host answers an authoritative empty page', () => {
      const view = remoteView()
      return view?.query === 'legacy jsonl sentinel' && view.status === 'ready' && view.rows.length === 0
    }, 20_000)
    await fixture.vt.waitForRender()
    assert.ok(viewport().includes('No matches'))
    assert.ok(!historyResultLines().some(line => line.includes(sentinel)))
    fixture.vt.sendInput('\x1b')
    await fixture.vt.waitForRender()
    assertLegacyFileUntouched()
    assert.deepEqual(hostUserTexts(), hostSubmitsAfterAccept,
      'an empty Host search dispatches no submission')

    // The active-scope face revokes the open seat when the Host working
    // directory changes, even though no Client file was ever involved.
    const cwdB = join(host.anchorDir, 'cwd-b')
    mkdirSync(cwdB, { recursive: true })
    fixture.vt.sendInput('\x12')
    await waitFor('the Remote History seat opened before the cwd change', () =>
      viewport().includes('Input History'), 15_000)
    await host.ctx.workingDirectory.set(agent, cwdB)
    await waitFor('the active-scope change retired the Remote History seat', () =>
      !viewport().includes('Input History'), 20_000)
    assertLegacyFileUntouched()
  } finally {
    await fixture.dispose()
  }
})

test('a blank Remote Session borrows same-directory peer history until its own prompt is accepted', { timeout: 60_000 }, async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const peerId = 'rbs-h1-peer-history'
  const mainId = 'rbs-h1-blank-main'
  const presetId = 'rbs-h1-blank-main-preset'
  const peerPrompt = 'peer prompt in the shared Host directory'
  const mainPrompt = 'main own prompt after directory borrowing'
  const host = await mountRemotePresentationHost(life, presetId, { pluginManagerProfile: true })
  await host.harness.create(SessionId(peerId), { provider: 'smoke', model: 'smoke' }, { cwd: host.anchorDir })
  const currentFile = historyFilePath(host.workRoot, host.anchorDir)
  const historyDirectory = dirname(currentFile)
  mkdirSync(historyDirectory, { recursive: true })
  const sentinel = 'legacy jsonl sentinel for blank directory borrowing'
  appendHistoryRecord(currentFile, {
    v: 2, content: sentinel, cwd: host.anchorDir, ts: 10, sessionId: mainId,
  }, undefined)
  const sentinelBytes = readFileSync(currentFile)
  const sentinelStat = statSync(currentFile)
  const filesBefore = readdirSync(historyDirectory).sort()
  const assertLegacyFileUntouched = (): void => {
    assert.ok(readFileSync(currentFile).equals(sentinelBytes), 'the legacy JSONL bytes changed')
    const after = statSync(currentFile)
    assert.equal(after.ino, sentinelStat.ino, 'the legacy JSONL inode was replaced')
    assert.equal(after.mtimeMs, sentinelStat.mtimeMs, 'the legacy JSONL was rewritten')
    assert.deepEqual(readdirSync(historyDirectory).sort(), filesBefore,
      'the Remote Client created or removed a user-history file')
  }

  const fixture = await mountRemoteRunner(life, {
    presetId,
    resumeSessionId: mainId,
    host,
    productionSerializer: true,
    beforeRunnerMount: async () => {
      // The aggregate has mounted the official SessionController, but the TUI
      // runner has not started. Admit the peer through that real Host authority,
      // then create the genuinely blank main Session before any Client seed.
      await host.ctx.sessionController.prompt({
        requestId: 'rbs-h1-peer-request' as never,
        sessionId: SessionId(peerId),
        mode: 'queue',
        content: [{ type: 'text', text: peerPrompt }] as never,
      }, new AbortController().signal)
      await waitFor('the peer prompt was accepted durably', () =>
        hostEventTexts(host, peerId, 'agent/inbox/spliced').some(value => value.includes(peerPrompt)), 20_000)
      await host.harness.create(SessionId(mainId), { provider: 'smoke', model: 'smoke' }, { cwd: host.anchorDir })
      for (const sessionId of [peerId, mainId]) {
        const session = host.ctx.sessions.get(SessionId(sessionId))
        assert.ok(session, `the real Host Session ${sessionId} exists`)
        assert.equal(await host.ctx.sessions.flush(session), true, `${sessionId} reached its durable flush boundary`)
      }
      const historyService = host.ctx.reflect.get(PI_TUI_HISTORY_SEARCH_NAMESPACE) as unknown as {
        verifySources(): Promise<void>
        index: {
          checkpointOf(sessionId: string): {
            nextSeq: number
            dirty: boolean
            uncertainSources: number
            effectiveCwd: string | null
          } | undefined
          hasOccurrences(sessionId: string): boolean
        }
      }
      await historyService.verifySources()
      const mainCheckpoint = historyService.index.checkpointOf(mainId)
      assert.deepEqual(mainCheckpoint && {
        nextSeq: mainCheckpoint.nextSeq,
        dirty: mainCheckpoint.dirty,
        uncertainSources: mainCheckpoint.uncertainSources,
        effectiveCwd: mainCheckpoint.effectiveCwd,
      }, {
        nextSeq: 0,
        dirty: false,
        uncertainSources: 0,
        effectiveCwd: host.anchorDir,
      }, 'the real index proves the main Session clean and accepted-zero at the shared Host directory')
      assert.equal(historyService.index.hasOccurrences(mainId), false, 'the main Session has no accepted occurrence')
      assert.equal(historyService.index.hasOccurrences(peerId), true, 'the peer accepted occurrence is in the same complete index cut')
    },
  })
  const editor = mountedEditor(fixture)
  const recall = fixture.override.inputRecall
  assert.ok(recall, 'the production runner owns the shared Client recall root')
  const viewport = (): string => fixture.vt.getViewport().join('\n')
  const remoteView = (): {
    scope: string
    query: string
    status: string
    rows: readonly unknown[]
  } | undefined => (editor as unknown as {
    historyPanel?: { remote?: { view(): { scope: string; query: string; status: string; rows: readonly unknown[] } } }
  }).historyPanel?.remote?.view()
  try {
    // This wait observes the production bootstrap's Host read and the real
    // editor mirror. The test never installs the borrowed rows itself.
    await waitFor('the production root receives qualified blank-directory proof', () =>
      recall.directoryPreference()?.sessionId === mainId, 20_000)
    await waitFor('the real editor projects the peer Directory prompt', () =>
      editor.getInputHistory().length === 1 && editor.getInputHistory()[0] === peerPrompt, 20_000)
    assert.deepEqual([...recall.snapshot()], [peerPrompt], 'the root owns one borrowed projection, not a Session result')
    assert.deepEqual(recall.directoryPreference(), { sessionId: mainId, cwd: host.anchorDir })
    assertLegacyFileUntouched()

    fixture.vt.sendInput('\x1b[A')
    await waitFor('the real ↑ recalls the borrowed peer prompt', () => editor.getDraft() === peerPrompt, 5_000)
    fixture.vt.sendInput('\x1b[B')
    await waitFor('↓ restores the blank main draft', () => editor.getDraft() === '', 5_000)

    fixture.vt.sendInput('\x12')
    await waitFor('the real History seat opens in the proven Directory scope', () => {
      const view = remoteView()
      return view?.scope === 'current' && view.status === 'ready'
        && view.rows.some(row => JSON.stringify(row).includes(peerPrompt))
    }, 20_000)
    await fixture.vt.waitForRender()
    assert.ok(viewport().includes('Current Directory'), 'the painted seat names the actual Directory scope')
    assert.ok(viewport().includes(peerPrompt), 'the painted result is the peer prompt, not the main Session empty page')
    assert.ok(!viewport().includes(sentinel), 'the legacy JSONL sentinel is not a Remote result')
    assertLegacyFileUntouched()
    fixture.vt.sendInput('\x1b')
    await waitFor('the History seat closes before main submission', () =>
      !viewport().includes('Input History'), 10_000)

    fixture.vt.sendInput(mainPrompt)
    await fixture.vt.waitForRender()
    fixture.vt.sendInput('\r')
    await waitFor('Host acceptance revokes the borrow and retains the main own prompt', () =>
      recall.directoryPreference() === undefined
      && recall.snapshot().length === 1
      && recall.snapshot()[0] === mainPrompt
      && editor.getInputHistory().length === 1
      && editor.getInputHistory()[0] === mainPrompt, 20_000)
    await waitFor('the main own prompt reaches the durable Host inbox', () =>
      hostEventTexts(host, mainId, 'agent/inbox/spliced').some(value => value.includes(mainPrompt)), 20_000)
    assert.equal(editor.getDraft(), '', 'the accepted main submission clears the composer')
    assert.equal(recall.snapshot().includes(peerPrompt), false, 'the peer borrowed row is removed from the root')
    assert.equal(editor.getInputHistory().includes(peerPrompt), false, 'the peer borrowed row is removed from the editor')

    fixture.vt.sendInput('\x12')
    await waitFor('the next History open returns to the main Session scope', () => {
      const view = remoteView()
      return view?.scope === 'session' && view.status === 'ready'
        && view.rows.some(row => JSON.stringify(row).includes(mainPrompt))
    }, 20_000)
    await fixture.vt.waitForRender()
    assert.ok(viewport().includes('Current Session'), 'the painted seat names the main Session scope after acceptance')
    assert.ok(viewport().includes(mainPrompt), 'the main Session result is its own accepted prompt')
    assert.ok(!viewport().includes(peerPrompt), 'the peer prompt is not a main Session result')
    assert.equal(hostEventTexts(host, mainId, 'agent/inbox/spliced').filter(value => value.includes(mainPrompt)).length, 1,
      'History browsing and recall dispatched no extra main prompt')
    assert.equal(hostEventTexts(host, peerId, 'agent/inbox/spliced').filter(value => value.includes(peerPrompt)).length, 1,
      'the peer prompt was admitted exactly once')
    assertLegacyFileUntouched()
  } finally {
    await fixture.dispose()
  }
})

test('a peer acceptance during the held Directory read prevents the stale ready from installing a borrow', { timeout: 60_000 }, async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const seedId = 'rbs-h1-stale-peer-seed'
  const mainId = 'rbs-h1-stale-peer-main'
  const presetId = 'rbs-h1-stale-peer-preset'
  const seedPrompt = 'directory seed prompt that must stay borrowed-only'
  const peerPrompt = 'external peer acceptance on the blank main Session'
  const ownPrompt = 'main own prompt after the stale Directory answer'
  const host = await mountRemotePresentationHost(life, presetId, { pluginManagerProfile: true })
  await host.harness.create(SessionId(seedId), { provider: 'smoke', model: 'smoke' }, { cwd: host.anchorDir })
  let releaseRead!: () => void
  const readGate = new Promise<void>(resolve => { releaseRead = resolve })
  life.defer(() => releaseRead())
  let held = false
  let returned = false
  let heldAnswer: unknown
  const fixture = await mountRemoteRunner(life, {
    presetId,
    resumeSessionId: mainId,
    host,
    productionSerializer: true,
    beforeRunnerMount: async presentation => {
      await host.ctx.sessionController.prompt({
        requestId: 'rbs-h1-stale-peer-seed-request' as never,
        sessionId: SessionId(seedId),
        mode: 'queue',
        content: [{ type: 'text', text: seedPrompt }] as never,
      }, new AbortController().signal)
      await waitFor('the directory seed prompt was accepted durably', () =>
        hostEventTexts(host, seedId, 'agent/inbox/spliced').some(value => value.includes(seedPrompt)), 20_000)
      await host.harness.create(SessionId(mainId), { provider: 'smoke', model: 'smoke' }, { cwd: host.anchorDir })
      for (const sessionId of [seedId, mainId]) {
        const session = host.ctx.sessions.get(SessionId(sessionId))
        assert.ok(session)
        assert.equal(await host.ctx.sessions.flush(session), true)
      }
      const historyService = host.ctx.reflect.get(PI_TUI_HISTORY_SEARCH_NAMESPACE) as unknown as {
        verifySources(): Promise<void>
      }
      await historyService.verifySources()
      const port = presentation.historySearch as unknown as {
        readBlankDirectoryRecall(
          request: { readonly sessionId: string; readonly cwd: string },
          signal: AbortSignal,
        ): Promise<unknown>
      }
      const realRead = port.readBlankDirectoryRecall
      assert.equal(typeof realRead, 'function')
      port.readBlankDirectoryRecall = async function heldDirectoryRead(request, signal) {
        // Stale-payload rule: finish the REAL Host read first, retain that exact
        // answer, then hold it. The released value is never reconstructed.
        const answer = await realRead.call(this, request, signal)
        if (request.sessionId !== mainId || held) return answer
        held = true
        heldAnswer = answer
        await readGate
        returned = true
        return answer
      }
    },
  })
  const editor = mountedEditor(fixture)
  const recall = fixture.override.inputRecall
  assert.ok(recall)
  const remoteView = (): {
    scope: string
    status: string
    rows: ReadonlyArray<{ readonly sessionId: string }>
  } | undefined => (editor as unknown as {
    historyPanel?: { remote?: { view(): { scope: string; status: string; rows: ReadonlyArray<{ readonly sessionId: string }> } } }
  }).historyPanel?.remote?.view()
  try {
    await waitFor('the real ready Directory answer is held', () => held, 20_000)
    assert.equal((heldAnswer as { kind?: string }).kind, 'ready')
    assert.ok(JSON.stringify(heldAnswer).includes(seedPrompt), 'the held real answer contains the directory seed row')

    await host.ctx.sessionController.prompt({
      requestId: 'rbs-h1-stale-peer-request' as never,
      sessionId: SessionId(mainId),
      mode: 'queue',
      content: [{ type: 'text', text: peerPrompt }] as never,
    }, new AbortController().signal)
    await waitFor('the peer acceptance advances the main Host-acceptance epoch', () =>
      recall.hostAcceptanceEpoch() === 1
      && hostEventTexts(host, mainId, 'agent/inbox/spliced').some(value => value.includes(peerPrompt)), 20_000)

    releaseRead()
    await waitFor('the held stale answer returned to the old flight', () => returned, 10_000)
    // The consumer continuation of the already-resolved wrapper runs before the
    // next event-loop turn; this is the causal barrier for the negative below.
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.equal(recall.directoryPreference(), undefined, 'the stale ready cannot install a Directory preference')
    assert.equal(recall.snapshot().includes(seedPrompt), false, 'the stale ready cannot install borrowed rows')
    assert.equal(editor.getInputHistory().includes(seedPrompt), false, 'the editor never mirrors the stale borrow')
    await waitFor('the deferred reproof admits the peer acceptance', () =>
      recall.snapshot().includes(peerPrompt), 20_000)

    fixture.vt.sendInput(ownPrompt)
    await fixture.vt.waitForRender()
    fixture.vt.sendInput('\r')
    await waitFor('the main own prompt is accepted after the peer input', () =>
      recall.snapshot().includes(ownPrompt)
      && hostEventTexts(host, mainId, 'agent/inbox/spliced').some(value => value.includes(ownPrompt)), 20_000)
    fixture.vt.sendInput('\x12')
    await waitFor('Ctrl+R opens the main Session scope after the stale answer', () => {
      const view = remoteView()
      return view?.scope === 'session' && view.status === 'ready'
        && view.rows.some(row => row.sessionId === mainId && JSON.stringify(row).includes(ownPrompt))
    }, 20_000)
    const rows = remoteView()?.rows ?? []
    assert.ok(rows.every(row => row.sessionId === mainId), 'Session scope contains only the current Session corpus')
    assert.ok(rows.some(row => JSON.stringify(row).includes(peerPrompt)), 'the peer acceptance belongs to the main Session')
    assert.ok(rows.every(row => !JSON.stringify(row).includes(seedPrompt)), 'the directory seed never becomes a Session result')
  } finally {
    releaseRead()
    await fixture.dispose()
  }
})

test('a local Host acceptance during the held Directory read fences the released ready', { timeout: 60_000 }, async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const seedId = 'rbs-h1-stale-local-seed'
  const mainId = 'rbs-h1-stale-local-main'
  const presetId = 'rbs-h1-stale-local-preset'
  const seedPrompt = 'directory seed prompt that must not revive after local acceptance'
  const ownPrompt = 'local own Host acceptance before the Directory answer'
  const host = await mountRemotePresentationHost(life, presetId, { pluginManagerProfile: true })
  await host.harness.create(SessionId(seedId), { provider: 'smoke', model: 'smoke' }, { cwd: host.anchorDir })
  let releaseRead!: () => void
  const readGate = new Promise<void>(resolve => { releaseRead = resolve })
  life.defer(() => releaseRead())
  let held = false
  let returned = false
  let heldAnswer: unknown
  const fixture = await mountRemoteRunner(life, {
    presetId,
    resumeSessionId: mainId,
    host,
    productionSerializer: true,
    beforeRunnerMount: async presentation => {
      await host.ctx.sessionController.prompt({
        requestId: 'rbs-h1-stale-local-seed-request' as never,
        sessionId: SessionId(seedId),
        mode: 'queue',
        content: [{ type: 'text', text: seedPrompt }] as never,
      }, new AbortController().signal)
      await waitFor('the directory seed prompt was accepted durably', () =>
        hostEventTexts(host, seedId, 'agent/inbox/spliced').some(value => value.includes(seedPrompt)), 20_000)
      await host.harness.create(SessionId(mainId), { provider: 'smoke', model: 'smoke' }, { cwd: host.anchorDir })
      for (const sessionId of [seedId, mainId]) {
        const session = host.ctx.sessions.get(SessionId(sessionId))
        assert.ok(session)
        assert.equal(await host.ctx.sessions.flush(session), true)
      }
      const historyService = host.ctx.reflect.get(PI_TUI_HISTORY_SEARCH_NAMESPACE) as unknown as {
        verifySources(): Promise<void>
      }
      await historyService.verifySources()
      const port = presentation.historySearch as unknown as {
        readBlankDirectoryRecall(
          request: { readonly sessionId: string; readonly cwd: string },
          signal: AbortSignal,
        ): Promise<unknown>
      }
      const realRead = port.readBlankDirectoryRecall
      assert.equal(typeof realRead, 'function')
      port.readBlankDirectoryRecall = async function heldDirectoryRead(request, signal) {
        const answer = await realRead.call(this, request, signal)
        if (request.sessionId !== mainId || held) return answer
        held = true
        heldAnswer = answer
        await readGate
        returned = true
        return answer
      }
    },
  })
  const editor = mountedEditor(fixture)
  const recall = fixture.override.inputRecall
  assert.ok(recall)
  const remoteView = (): {
    scope: string
    status: string
    rows: ReadonlyArray<{ readonly sessionId: string }>
  } | undefined => (editor as unknown as {
    historyPanel?: { remote?: { view(): { scope: string; status: string; rows: ReadonlyArray<{ readonly sessionId: string }> } } }
  }).historyPanel?.remote?.view()
  try {
    await waitFor('the real ready Directory answer is held', () => held, 20_000)
    assert.equal((heldAnswer as { kind?: string }).kind, 'ready')
    assert.ok(JSON.stringify(heldAnswer).includes(seedPrompt), 'the held real answer contains the directory seed row')

    fixture.vt.sendInput(ownPrompt)
    await fixture.vt.waitForRender()
    fixture.vt.sendInput('\r')
    await waitFor('local Host acceptance advances the epoch before the Directory answer is released', () =>
      recall.hostAcceptanceEpoch() === 1
      && recall.snapshot().includes(ownPrompt)
      && hostEventTexts(host, mainId, 'agent/inbox/spliced').some(value => value.includes(ownPrompt)), 20_000)
    assert.equal(recall.directoryPreference(), undefined, 'acceptance before proof leaves no Directory preference')

    releaseRead()
    await waitFor('the held stale answer returned to the old flight', () => returned, 10_000)
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.equal(recall.directoryPreference(), undefined, 'the released ready cannot install a late Directory preference')
    assert.deepEqual([...recall.snapshot()], [ownPrompt], 'the released ready cannot replace the accepted own projection')
    assert.deepEqual([...editor.getInputHistory()], [ownPrompt], 'the editor keeps only the accepted own row')

    fixture.vt.sendInput('\x12')
    await waitFor('Ctrl+R remains in the main Session scope after the released answer', () => {
      const view = remoteView()
      return view?.scope === 'session' && view.status === 'ready'
        && view.rows.some(row => row.sessionId === mainId && JSON.stringify(row).includes(ownPrompt))
    }, 20_000)
    const rows = remoteView()?.rows ?? []
    assert.ok(rows.every(row => row.sessionId === mainId), 'Session scope contains only the current Session corpus')
    assert.ok(rows.every(row => !JSON.stringify(row).includes(seedPrompt)), 'the stale Directory seed is not a Session result')
  } finally {
    releaseRead()
    await fixture.dispose()
  }
})

test('an original Session seed held across local acceptance merges old Host rows with own exactly once', { timeout: 60_000 }, async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const mainId = 'rbs-h1-held-original-seed'
  const presetId = 'rbs-h1-held-original-seed-preset'
  const oldPrompt = 'held-original prompt 1'
  const ownPrompt = 'local own acceptance while the original seed is held'
  const host = await mountRemotePresentationHost(life, presetId, { pluginManagerProfile: true })
  await host.harness.create(SessionId(mainId), { provider: 'smoke', model: 'smoke' }, { cwd: host.anchorDir })
  seedTurns(host.ctx.sessions.get(SessionId(mainId)) as unknown as {
    append(type: string, data: unknown, options?: { surfaceOp?: 'append' }): void
  }, 1, 1, 'held-original')
  let releaseSeed!: () => void
  const seedGate = new Promise<void>(resolve => { releaseSeed = resolve })
  life.defer(() => releaseSeed())
  let seedReads = 0
  let held = false
  let heldAnswer: unknown
  let replacementEntered = false
  let replacementReturned = false
  let releaseReplacement!: () => void
  const replacementGate = new Promise<void>(resolve => { releaseReplacement = resolve })
  life.defer(() => releaseReplacement())
  const fixture = await mountRemoteRunner(life, {
    presetId,
    resumeSessionId: mainId,
    host,
    productionSerializer: true,
    beforeRunnerMount: presentation => {
      const port = presentation.historySearch as unknown as {
        readSessionRecall(request: { readonly sessionId: string }, signal: AbortSignal): Promise<unknown>
      }
      const realRead = port.readSessionRecall
      port.readSessionRecall = async function heldOriginalSeed(request, signal) {
        const answer = await realRead.call(this, request, signal)
        if (request.sessionId !== mainId) return answer
        seedReads += 1
        if (!held) {
          held = true
          heldAnswer = answer
          await seedGate
        } else if (seedReads === 2) {
          replacementEntered = true
          await replacementGate
          replacementReturned = true
        }
        return answer
      }
      life.defer(() => { port.readSessionRecall = realRead })
    },
  })
  const editor = mountedEditor(fixture)
  const recall = fixture.override.inputRecall
  assert.ok(recall)
  try {
    await waitFor('the original Session seed answer is held', () => held, 20_000)
    assert.equal((heldAnswer as { kind?: string }).kind, 'ready')
    assert.ok(JSON.stringify(heldAnswer).includes(oldPrompt), 'the held original answer contains the old Host row')
    assert.deepEqual([...editor.getInputHistory()], [], 'the held original seed is not visible yet')

    fixture.vt.sendInput(ownPrompt)
    await fixture.vt.waitForRender()
    fixture.vt.sendInput('\r')
    await waitFor('local Host acceptance is remembered while the original seed remains held', () =>
      recall.snapshot().length === 1
      && recall.snapshot()[0] === ownPrompt
      && hostEventTexts(host, mainId, 'agent/inbox/spliced').some(value => value.includes(ownPrompt)), 20_000)
    assert.equal(seedReads, 1, 'acceptance does not cancel the already-admitted original Session seed')

    releaseSeed()
    await waitFor('the original result merges before any replacement answer returns', () =>
      replacementEntered && !replacementReturned
      && recall.snapshot().includes(oldPrompt)
      && recall.snapshot().includes(ownPrompt), 20_000)
    assert.deepEqual([...recall.snapshot()], [ownPrompt, oldPrompt],
      'the original Host rows and local own occurrence merge in the original answer turn')
    assert.deepEqual([...editor.getInputHistory()], [ownPrompt, oldPrompt],
      'the real editor mirror merges without waiting for another Host answer')
    releaseReplacement()
    await waitFor('the deferred replacement read settles', () => replacementReturned, 10_000)
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.deepEqual([...recall.snapshot()], [ownPrompt, oldPrompt],
      'the deferred replacement does not duplicate or reorder the merged rows')
  } finally {
    releaseSeed()
    releaseReplacement()
    await fixture.dispose()
  }
})

test('a terminal unavailable blank-seed Inspector skips Directory recall and releases its cwd subscription', { timeout: 60_000 }, async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const mainId = 'rbs-h1-terminal-inspector'
  const presetId = 'rbs-h1-terminal-inspector-preset'
  const host = await mountRemotePresentationHost(life, presetId, { pluginManagerProfile: true })
  await host.harness.create(SessionId(mainId), { provider: 'smoke', model: 'smoke' }, { cwd: host.anchorDir })
  let blankSeedObserved = false
  let faultDelivered = false
  let blankDirectoryReads = 0
  let inspectorDisposes = 0
  let latestMainSubscription: { released: boolean } | undefined
  let historySubscription: { released: boolean } | undefined
  const fixture = await mountRemoteRunner(life, {
    presetId,
    resumeSessionId: mainId,
    host,
    productionSerializer: true,
    beforeRunnerMount: async (presentation, aggregate) => {
      const mainSession = host.ctx.sessions.get(SessionId(mainId))
      assert.ok(mainSession)
      assert.equal(await host.ctx.sessions.flush(mainSession), true)
      const historyService = host.ctx.reflect.get(PI_TUI_HISTORY_SEARCH_NAMESPACE) as unknown as {
        verifySources(): Promise<void>
      }
      await historyService.verifySources()
      const port = presentation.historySearch as unknown as {
        readSessionRecall(request: { readonly sessionId: string }, signal: AbortSignal): Promise<unknown>
        readBlankDirectoryRecall(request: { readonly sessionId: string; readonly cwd: string }, signal: AbortSignal): Promise<unknown>
      }
      const realSeed = port.readSessionRecall
      port.readSessionRecall = async function observedSeed(request, signal) {
        const answer = await realSeed.call(this, request, signal)
        const value = answer as { kind?: string; items?: readonly unknown[] }
        if (request.sessionId === mainId && value.kind === 'ready' && value.items?.length === 0) blankSeedObserved = true
        return answer
      }
      const realBlankRead = port.readBlankDirectoryRecall
      port.readBlankDirectoryRecall = function countedBlankRead(request, signal) {
        blankDirectoryReads += 1
        return realBlankRead.call(this, request, signal)
      }
      const facts = presentation.sessionFacts
      const realSubscribe = facts.subscribeWorkingDirectory
      facts.subscribeWorkingDirectory = function observedWorkingDirectory(sessionId, listener) {
        const unsubscribe = realSubscribe.call(this, sessionId, listener)
        const entry = { released: false }
        if (sessionId === mainId) latestMainSubscription = entry
        return () => {
          entry.released = true
          unsubscribe?.()
        }
      }
      const workspaceFacts = aggregate.selected.backend.sessionWorkspaceFacts
      const realOpen = workspaceFacts.openInspector
      if (realOpen === undefined) throw new Error('the real Remote workspace Inspector is unavailable')
      workspaceFacts.openInspector = function terminalInspector(sessionId, onInvalidated) {
        const inspector = realOpen.call(this, sessionId, onInvalidated)
        if (sessionId !== mainId || !blankSeedObserved || faultDelivered) return inspector
        faultDelivered = true
        historySubscription = latestMainSubscription
        return {
          read: async () => ({ kind: 'unavailable' as const, message: 'terminal Inspector unavailable' }),
          dispose: () => {
            inspectorDisposes += 1
            inspector.dispose()
          },
        }
      }
      life.defer(() => {
        port.readSessionRecall = realSeed
        port.readBlankDirectoryRecall = realBlankRead
        facts.subscribeWorkingDirectory = realSubscribe
        workspaceFacts.openInspector = realOpen
      })
    },
  })
  const editor = mountedEditor(fixture)
  const recall = fixture.override.inputRecall
  assert.ok(recall)
  try {
    await waitFor('the real blank Session seed is observed', () => blankSeedObserved, 20_000)
    await waitFor('the terminal Inspector fault is delivered', () => faultDelivered, 20_000)
    await waitFor('the terminal Inspector answer settles and releases the exact cwd subscription', () =>
      inspectorDisposes === 1 && historySubscription?.released === true, 20_000)
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.equal(blankDirectoryReads, 0, 'terminal Inspector unavailability never starts the optional Directory read')
    assert.equal(recall.directoryPreference(), undefined, 'terminal Inspector unavailability installs no borrow preference')
    assert.deepEqual([...editor.getInputHistory()], [], 'the blank Session keeps an empty recall projection')
  } finally {
    await fixture.dispose()
  }
})

test('a measured refold retires an installed borrow and reproofs only after ACK', { timeout: 60_000 }, async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const seedId = 'rbs-h1-refold-seed'
  const mainId = 'rbs-h1-refold-main'
  const presetId = 'rbs-h1-refold-preset'
  const seedPrompt = 'directory seed restored after refold'
  const host = await mountRemotePresentationHost(life, presetId, { pluginManagerProfile: true })
  await host.harness.create(SessionId(seedId), { provider: 'smoke', model: 'smoke' }, { cwd: host.anchorDir })
  let blankReads = 0
  let refoldSink: ((sessionId: string, reason?: 'recovery') => void) | undefined
  const fixture = await mountRemoteRunner(life, {
    presetId,
    resumeSessionId: mainId,
    host,
    productionSerializer: true,
    beforeRunnerMount: async presentation => {
      await host.ctx.sessionController.prompt({
        requestId: 'rbs-h1-refold-seed-request' as never,
        sessionId: SessionId(seedId),
        mode: 'queue',
        content: [{ type: 'text', text: seedPrompt }] as never,
      }, new AbortController().signal)
      await waitFor('the refold directory seed was accepted durably', () =>
        hostEventTexts(host, seedId, 'agent/inbox/spliced').some(value => value.includes(seedPrompt)), 20_000)
      await host.harness.create(SessionId(mainId), { provider: 'smoke', model: 'smoke' }, { cwd: host.anchorDir })
      for (const sessionId of [seedId, mainId]) {
        const session = host.ctx.sessions.get(SessionId(sessionId))
        assert.ok(session)
        assert.equal(await host.ctx.sessions.flush(session), true)
      }
      const historyService = host.ctx.reflect.get(PI_TUI_HISTORY_SEARCH_NAMESPACE) as unknown as {
        verifySources(): Promise<void>
      }
      await historyService.verifySources()
      const port = presentation.historySearch as unknown as {
        readBlankDirectoryRecall(request: { readonly sessionId: string; readonly cwd: string }, signal: AbortSignal): Promise<unknown>
      }
      const realBlankRead = port.readBlankDirectoryRecall
      if (realBlankRead === undefined) throw new Error('the real optional blank-directory read is unavailable')
      port.readBlankDirectoryRecall = async function countedBlankRead(this: unknown, request, signal) {
        const answer = await realBlankRead.call(this, request, signal)
        if (request.sessionId === mainId) blankReads += 1
        return answer
      }
      const ingress = presentation.liveIngress
      const realSubscribe = ingress.subscribe
      ingress.subscribe = function observedIngress(sessionId, sinks, hydrate) {
        if (sessionId === mainId) refoldSink = sinks.onWindowRefoldRequired
        return realSubscribe.call(this, sessionId, sinks, hydrate)
      }
      life.defer(() => {
        port.readBlankDirectoryRecall = realBlankRead
        ingress.subscribe = realSubscribe
      })
    },
  })
  const editor = mountedEditor(fixture)
  const recall = fixture.override.inputRecall
  assert.ok(recall)
  try {
    await waitFor('the real borrow is installed before the refold', () =>
      recall.directoryPreference()?.sessionId === mainId
      && editor.getInputHistory().length === 1
      && editor.getInputHistory()[0] === seedPrompt, 20_000)
    assert.equal(blankReads, 1)
    const requestRefold = refoldSink
    if (requestRefold === undefined) throw new Error('the live ingress refold sink was not subscribed')
    requestRefold(mainId, 'recovery')
    await waitFor('the measured refold retires the installed borrow', () =>
      recall.directoryPreference() === undefined
      && !editor.getInputHistory().includes(seedPrompt), 20_000)
    await waitFor('the current ACK reproofs only the real borrow', () =>
      blankReads >= 2
      && recall.directoryPreference()?.sessionId === mainId
      && editor.getInputHistory().length === 1
      && editor.getInputHistory()[0] === seedPrompt, 20_000)
  } finally {
    await fixture.dispose()
  }
})

test('a same-carrier recovery during pending borrow admission cannot revive a stale ready', { timeout: 60_000 }, async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const seedId = 'rbs-h1-pending-recovery-seed'
  const mainId = 'rbs-h1-pending-recovery-main'
  const presetId = 'rbs-h1-pending-recovery-preset'
  const seedPrompt = 'directory seed held before the recovery'
  const acceptedPrompt = 'accepted during the same-carrier recovery gap'
  const host = await mountRemotePresentationHost(life, presetId, { pluginManagerProfile: true })
  await host.harness.create(SessionId(seedId), { provider: 'smoke', model: 'smoke' }, { cwd: host.anchorDir })
  let releaseFirst!: () => void
  const firstGate = new Promise<void>(resolve => { releaseFirst = resolve })
  life.defer(() => releaseFirst())
  let firstHeld = false
  let firstReturned = false
  let blankReads = 0
  let sessionSeedReads = 0
  let suppressed = false
  let refoldSink: ((sessionId: string, reason?: 'recovery') => void) | undefined
  let carrierToken: unknown
  let mainAgent: { readonly session: object } | undefined
  const fixture = await mountRemoteRunner(life, {
    presetId,
    resumeSessionId: mainId,
    host,
    productionSerializer: true,
    beforeRunnerMount: async presentation => {
      await host.ctx.sessionController.prompt({
        requestId: 'rbs-h1-pending-seed-request' as never,
        sessionId: SessionId(seedId),
        mode: 'queue',
        content: [{ type: 'text', text: seedPrompt }] as never,
      }, new AbortController().signal)
      await waitFor('the pending-recovery directory seed was accepted durably', () =>
        hostEventTexts(host, seedId, 'agent/inbox/spliced').some(value => value.includes(seedPrompt)), 20_000)
      mainAgent = await host.harness.create(SessionId(mainId), { provider: 'smoke', model: 'smoke' }, { cwd: host.anchorDir })
      for (const sessionId of [seedId, mainId]) {
        const session = host.ctx.sessions.get(SessionId(sessionId))
        assert.ok(session)
        assert.equal(await host.ctx.sessions.flush(session), true)
      }
      const historyService = host.ctx.reflect.get(PI_TUI_HISTORY_SEARCH_NAMESPACE) as unknown as {
        verifySources(): Promise<void>
      }
      await historyService.verifySources()
      const port = presentation.historySearch as unknown as {
        readSessionRecall(request: { readonly sessionId: string }, signal: AbortSignal): Promise<unknown>
        readBlankDirectoryRecall(request: { readonly sessionId: string; readonly cwd: string }, signal: AbortSignal): Promise<unknown>
      }
      const realSessionRead = port.readSessionRecall
      port.readSessionRecall = async function countedSessionRead(this: unknown, request, signal) {
        const answer = await realSessionRead.call(this, request, signal)
        if (request.sessionId === mainId) {
          sessionSeedReads += 1
          if (sessionSeedReads === 1) carrierToken = presentation.sessionFacts.captureTransportToken(mainId)
        }
        return answer
      }
      const realBlankRead = port.readBlankDirectoryRecall
      if (realBlankRead === undefined) throw new Error('the real optional blank-directory read is unavailable')
      port.readBlankDirectoryRecall = async function heldFirstBlankRead(this: unknown, request, signal) {
        const answer = await realBlankRead.call(this, request, signal)
        if (request.sessionId !== mainId) return answer
        blankReads += 1
        if (blankReads === 1) {
          firstHeld = true
          await firstGate
          firstReturned = true
        }
        return answer
      }
      const ingress = presentation.liveIngress
      const realSubscribe = ingress.subscribe
      ingress.subscribe = function suppressingIngress(sessionId, sinks, hydrate) {
        if (sessionId !== mainId) return realSubscribe.call(this, sessionId, sinks, hydrate)
        refoldSink = sinks.onWindowRefoldRequired
        const wrapped = {
          ...sinks,
          onDurableEvent: (id: string, event: unknown) => {
            const record = event as { readonly type?: unknown; readonly data?: { readonly content?: readonly { readonly text?: unknown }[] } }
            const text = record.type === 'user/message'
              ? record.data?.content?.map(item => String(item.text ?? '')).join(' ') ?? ''
              : ''
            if (id === mainId && text.includes(acceptedPrompt)) {
              suppressed = true
              return
            }
            return sinks.onDurableEvent(id, event as Parameters<typeof sinks.onDurableEvent>[1])
          },
        }
        return realSubscribe.call(this, sessionId, wrapped, hydrate)
      }
      life.defer(() => {
        port.readSessionRecall = realSessionRead
        port.readBlankDirectoryRecall = realBlankRead
        ingress.subscribe = realSubscribe
      })
    },
  })
  const editor = mountedEditor(fixture)
  const recall = fixture.override.inputRecall
  assert.ok(recall)
  try {
    await waitFor('the first positive Directory answer is held before any proof is installed', () =>
      firstHeld && recall.directoryPreference() === undefined, 20_000)
    const mainAppend = (mainAgent as unknown as {
      readonly session: { append(type: string, data: unknown, options?: { surfaceOp?: 'append' }): void }
    }).session
    mainAppend.append('user/message', {
      id: 'u-rbs-h1-pending-recovery',
      role: 'user',
      content: [{ type: 'text', text: acceptedPrompt }],
      source: { kind: 'user' },
    }, { surfaceOp: 'append' })
    await waitFor('the accepted event was withheld from incremental delivery', () => suppressed, 20_000)
    const requestRefold = refoldSink
    if (requestRefold === undefined) throw new Error('the live ingress refold sink was not subscribed')
    requestRefold(mainId, 'recovery')
    await waitFor('the current refold ACK started one fresh Session seed containing the accepted input', () =>
      sessionSeedReads >= 2 && recall.snapshot().includes(acceptedPrompt)
      && fixture.override.presentation.sessionFacts.isTransportTokenCurrent(mainId, carrierToken), 20_000)
    releaseFirst()
    await waitFor('the stale first answer returned', () => firstReturned, 10_000)
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.equal(recall.directoryPreference(), undefined, 'the stale pending ready never installs a preference')
    assert.ok(recall.snapshot().includes(acceptedPrompt), 'the current seed owns the accepted input')
    assert.ok(!recall.snapshot().includes(seedPrompt), 'the stale Directory rows never enter the root')
    assert.ok(!editor.getInputHistory().includes(seedPrompt), 'the stale Directory rows never reach the editor')
    assert.equal(fixture.override.presentation.sessionFacts.isTransportTokenCurrent(mainId, carrierToken), true,
      'the recovery happened on the SAME transport carrier, not a reconnect surrogate')
  } finally {
    releaseFirst()
    await fixture.dispose()
  }
})

test('a blank Session fails closed against a real old Host descriptor set without borrowing', { timeout: 60_000 }, async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const sourceId = 'rbs-h1-old-host-source'
  const blankId = 'rbs-h1-old-host-blank'
  const presetId = 'rbs-h1-old-host-preset'
  const sourcePrompt = 'old Host source row in the exact directory'
  let omittedBlankDescriptor = false
  const host = await mountRemotePresentationHost(life, presetId, {
    pluginManagerProfile: true,
    beforeHostRuntime: async ctx => {
      // Fixture-local registration control: preserve the real contribution,
      // registry, service and transport; omit ONLY the fourth history method.
      const registry = ctx.typert as unknown as {
        register(contribution: {
          readonly invocations?: readonly { readonly id?: string }[]
        }): () => void
      }
      const realRegister = registry.register.bind(registry)
      registry.register = contribution => {
        const invocations = (contribution.invocations ?? [])
          .filter(descriptor => descriptor.id !== PI_TUI_HISTORY_SEARCH_BLANK_DIRECTORY_RECALL.id)
        omittedBlankDescriptor = invocations.length !== (contribution.invocations?.length ?? 0)
        return realRegister({ ...contribution, invocations })
      }
    },
  })
  assert.equal(omittedBlankDescriptor, true, 'the Host registered the base-equivalent descriptor set')
  assert.equal(host.ctx.typert.local.get('piTuiHistorySearch/readBlankDirectoryRecall'), undefined,
    'the real Host registry has no fourth descriptor')
  assert.ok(host.ctx.typert.local.get('piTuiHistorySearch/readSessionRecall') !== undefined,
    'the three original history descriptors remain registered')

  let blankAttempted = false
  let blankSettled = false
  let blankFailed = false
  const fixture = await mountRemoteRunner(life, {
    presetId,
    resumeSessionId: blankId,
    host,
    productionSerializer: true,
    beforeRunnerMount: async presentation => {
      const sourceAgent = await host.harness.create(SessionId(sourceId), { provider: 'smoke', model: 'smoke' }, { cwd: host.anchorDir })
      await host.ctx.sessionController.prompt({
        requestId: 'rbs-h1-old-host-source-request' as never,
        sessionId: SessionId(sourceId),
        mode: 'queue',
        content: [{ type: 'text', text: sourcePrompt }] as never,
      }, new AbortController().signal)
      await waitFor('the old-descriptor Host accepted the source prompt', () =>
        hostEventTexts(host, sourceId, 'agent/inbox/spliced').some(value => value.includes(sourcePrompt)), 20_000)
      assert.equal(sourceAgent.session.header.cwd, host.anchorDir)
      await host.harness.create(SessionId(blankId), { provider: 'smoke', model: 'smoke' }, { cwd: host.anchorDir })
      for (const sessionId of [sourceId, blankId]) {
        const session = host.ctx.sessions.get(SessionId(sessionId))
        assert.ok(session)
        assert.equal(await host.ctx.sessions.flush(session), true)
      }
      const historyService = host.ctx.reflect.get(PI_TUI_HISTORY_SEARCH_NAMESPACE) as unknown as {
        verifySources(): Promise<void>
      }
      await historyService.verifySources()
      const port = presentation.historySearch as unknown as {
        readBlankDirectoryRecall(
          request: { readonly sessionId: string; readonly cwd: string },
          signal: AbortSignal,
        ): Promise<unknown>
        readSessionRecall(
          request: { readonly sessionId: string },
          signal: AbortSignal,
        ): Promise<unknown>
      }
      const realBlankRead = port.readBlankDirectoryRecall
      assert.equal(typeof realBlankRead, 'function')
      port.readBlankDirectoryRecall = async function observedBlankRead(this: unknown, request, signal) {
        if (request.sessionId !== blankId) return realBlankRead.call(this, request, signal)
        blankAttempted = true
        try {
          return await realBlankRead.call(this, request, signal)
        } catch (error) {
          blankFailed = error instanceof Error
          throw error
        } finally {
          blankSettled = true
        }
      }
    },
  })
  const editor = mountedEditor(fixture)
  const recall = fixture.override.inputRecall
  assert.ok(recall)
  const viewport = (): string => fixture.vt.getViewport().join('\n')
  const remoteView = (): {
    scope: string
    query: string
    status: string
    rows: readonly unknown[]
  } | undefined => (editor as unknown as {
    historyPanel?: { remote?: { view(): { scope: string; query: string; status: string; rows: readonly unknown[] } } }
  }).historyPanel?.remote?.view()
  try {
    await waitFor('the real blank seed admitted the optional Directory read and it settled', () =>
      blankAttempted && blankSettled && blankFailed, 20_000)
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.deepEqual([...recall.snapshot()], [], 'the missing route never creates borrowed rows')
    assert.deepEqual([...editor.getInputHistory()], [], 'the real editor never mirrors borrowed rows')
    assert.equal(recall.directoryPreference(), undefined, 'no Directory preference survives the missing route')

    fixture.vt.sendInput('\x12')
    await waitFor('a new Ctrl+R seat defaults to and paints the actual Session scope', () => {
      const view = remoteView()
      return view?.scope === 'session' && view.status === 'ready' && viewport().includes('Current Session')
    }, 20_000)
    fixture.vt.sendInput('\t')
    await waitFor('manual Directory scope is admitted on the same blank target', () =>
      remoteView()?.scope === 'current', 20_000)
    fixture.vt.sendInput(sourcePrompt)
    await waitFor('manual Directory search returns the real same-directory row', () => {
      const view = remoteView()
      return view?.scope === 'current' && view.query === sourcePrompt && view.status === 'ready'
        && view.rows.some(row => JSON.stringify(row).includes(sourcePrompt))
    }, 20_000)

    const port = fixture.override.presentation.historySearch as unknown as {
      readSessionRecall(request: { readonly sessionId: string }, signal: AbortSignal): Promise<unknown>
    }
    const sessionAnswer = await port.readSessionRecall({ sessionId: sourceId }, new AbortController().signal)
    assert.equal((sessionAnswer as { kind?: string }).kind, 'ready')
    assert.ok(JSON.stringify(sessionAnswer).includes(sourcePrompt),
      'the unchanged Session recall method still retrieves the source Session own row')
  } finally {
    await fixture.dispose()
  }
})
