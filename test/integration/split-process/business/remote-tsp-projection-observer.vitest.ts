/**
 * A real two-process Split qualification of the TSP projection observer: a
 * Connection generation rollover under one Session id must re-bind the
 * committed transcript projection into a new presentation scope, with the new
 * binding's projection (including the Host answer released after the Client
 * observed the dropped generation) reaching the observer under that new
 * identity. Old-owner frames never enter the new scope.
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { expect, test } from 'vitest'
import { readOfficialClientRecords } from '../../../support/split-process-client.ts'
import { foldWireNodes, type WireNode } from '../../../support/tsp-picker-wire.ts'
import {
  createSplitProcessScene,
  type SplitProcessClient,
  type SplitProcessScene,
  type SplitProcessTspFrame,
} from '../../../support/split-process-fixture.ts'

type WorkEvent = Record<string, any>

const fixtureHelpers = await import(
  pathToFileURL(join(process.cwd(), 'scripts', 'lib', 'split-smoke-fixtures.mjs')).href
) as {
  waitForC1WorkEvent(
    root: string,
    predicate: (event: WorkEvent) => boolean,
    label: string,
    timeoutMs?: number,
  ): Promise<WorkEvent>
}

function clientDirectories(scene: SplitProcessScene, label: string): { home: string; cwd: string } {
  const root = join(scene.workDir, 'clients', label)
  const home = join(root, 'home')
  const cwd = join(root, 'cwd')
  mkdirSync(home, { recursive: true, mode: 0o700 })
  mkdirSync(cwd, { recursive: true, mode: 0o700 })
  return { home, cwd }
}

function wireText(node: WireNode): string {
  if (typeof node.p.text === 'string') return node.p.text
  if (!Array.isArray(node.p.spans)) return ''
  return node.p.spans.map(entry => {
    if (typeof entry === 'string') return entry
    if (entry !== null && typeof entry === 'object' && typeof (entry as { t?: unknown }).t === 'string') {
      return (entry as { t: string }).t
    }
    return ''
  }).join('')
}

function transcriptScopeOf(node: WireNode): string | undefined {
  return /^main\.(s\d+)-/u.exec(node.id)?.[1]
}

function liveTranscriptScopes(frames: readonly SplitProcessTspFrame[]): string[] {
  const scopes = new Set<string>()
  for (const node of foldWireNodes(frames)) {
    const scope = transcriptScopeOf(node)
    if (scope !== undefined) scopes.add(scope)
  }
  return [...scopes].sort((left, right) => Number(left.slice(1)) - Number(right.slice(1)))
}

function transcriptTexts(frames: readonly SplitProcessTspFrame[], scope: string): string[] {
  return foldWireNodes(frames)
    .filter(node => node.id.startsWith(`main.${scope}-`))
    .map(wireText)
    .filter(text => text !== '')
}

async function waitForRecordAfter(
  client: SplitProcessClient,
  afterIndex: number,
  predicate: (record: Record<string, any>) => boolean,
  label: string,
  timeoutMs = 120_000,
): Promise<Record<string, any>> {
  const started = Date.now()
  for (;;) {
    const record = readOfficialClientRecords(client.recordFile, client.label, { allowIncompleteTail: true })
      .slice(afterIndex)
      .find(predicate)
    if (record !== undefined) return record
    if (Date.now() - started >= timeoutMs) {
      throw new Error(`${label}: no matching official Client record within ${String(timeoutMs)}ms`)
    }
    await sleep(25)
  }
}

interface TspObservation {
  readonly frames: SplitProcessTspFrame[]
  pump(): Promise<number>
  waitFor(predicate: (frames: readonly SplitProcessTspFrame[]) => boolean, label: string, timeoutMs?: number): Promise<void>
}

function observeTsp(client: SplitProcessClient): TspObservation {
  const state = { frames: [] as SplitProcessTspFrame[] }
  const pump = async (): Promise<number> => {
    const chunk = await client.tspFrames(state.frames.length)
    state.frames.push(...chunk.frames)
    expect(chunk.total, 'the Supervisor wire snapshot agrees with the collected frames').toBe(state.frames.length)
    return chunk.frames.length
  }
  return {
    get frames() { return state.frames },
    pump,
    async waitFor(predicate, label, timeoutMs = 120_000) {
      const started = Date.now()
      for (;;) {
        await pump()
        if (predicate(state.frames)) return
        if (Date.now() - started >= timeoutMs) {
          const scopes = liveTranscriptScopes(state.frames)
          throw new Error(`${label}: timed out after ${String(state.frames.length)} frames (scopes=${JSON.stringify(scopes)})`)
        }
        await sleep(25)
      }
    },
  }
}

test('a Split Connection rollover under one Session id re-binds the TSP projection to a new scope', { timeout: 600_000 }, async () => {
  const scene = await createSplitProcessScene()
  let primary: unknown
  try {
    const host = await scene.startHost({ scenario: 'long-turn' })
    const client = await scene.startClient({
      label: 'tsp-observer',
      ...clientDirectories(scene, 'tsp-observer'),
      cols: 120,
      rows: 40,
      tsp: true,
    })
    expect(client.ready.transport, 'the real Client authenticated the Split carrier').toBe('connected')
    expect(client.ready.surfaceMounted, 'the real TSP renderer mounted its surface').toBe(true)
    const observation = observeTsp(client)
    await observation.waitFor(frames => frames.length > 0, 'the TSP renderer emits its first frame')

    const sessionsBefore = new Set(await scene.sessionIds())
    const prompt = 'tsp observer rollover prompt'
    await client.submit(prompt)
    const sessionId = await scene.waitForNewSessionId(sessionsBefore, 'the TSP Client created a Session')
    await fixtureHelpers.waitForC1WorkEvent(host.workloadRoot!,
      event => event.kind === 'long-turn-held' && event.sessionId === sessionId,
      'the held Host Turn')
    await scene.waitForSessionEvent(sessionId, 0, event => event.type === 'turn/start', 'the held turn/start')
    await scene.waitForSessionEvent(sessionId, 0,
      event => event.type === 'user/message' && JSON.stringify(event.data).includes(prompt),
      'the durable prompt')
    await observation.waitFor(frames =>
      transcriptTexts(frames, liveTranscriptScopes(frames)[0] ?? '').some(text => text.includes(prompt)),
    'the initial projection reaches the TSP observer')

    const beforeStatus = await client.waitForSurfaceStatus(record =>
      record.transport === 'connected'
      && record.sessionOpen === true
      && record.openSessionId === sessionId
      && typeof record.generationId === 'number',
    'the open Session generation before rollover')
    const generationBefore = Number(beforeStatus.generationId)
    expect(Number.isInteger(generationBefore), 'the carrier reports a real Connection generation').toBe(true)
    const preRolloverScopes = liveTranscriptScopes(observation.frames)
    expect(preRolloverScopes, 'the initial projection owns exactly one presentation scope').toHaveLength(1)
    const oldScope = preRolloverScopes[0]!
    expect(transcriptTexts(observation.frames, oldScope).some(text => text.includes('long-turn answer 1')),
      'the held answer never reached the old projection scope').toBe(false)
    await observation.pump()
    const frameBoundary = observation.frames.length

    const statusBoundary = readOfficialClientRecords(client.recordFile, client.label, { allowIncompleteTail: true }).length
    await client.signal('SIGUSR1')
    const lost = await waitForRecordAfter(client, statusBoundary,
      record => record.m4b2s === 'surface-status' && record.transport !== 'connected' && record.generationId === undefined,
      'the Client observed the dropped carrier generation')
    expect(lost.host?.instanceId, 'the old Host identity was lost with its generation').toBe(beforeStatus.host?.instanceId)

    // The Host answer is released only after the Client observed the dropped
    // generation: its committed content can reach the observer only through
    // the new binding's projection.
    writeFileSync(host.holdReleasePath!, 'release\n', { mode: 0o600, flag: 'wx' })
    await scene.waitForSessionEvent(sessionId, 0, event => event.type === 'turn/end', 'the released Turn settled')
    await scene.waitForSessionEvent(sessionId, 0,
      event => event.type === 'assistant/message' && JSON.stringify(event.data).includes('long-turn answer 1'),
      'the answer committed on the Host')
    const replaced = await waitForRecordAfter(client, statusBoundary,
      record => record.m4b2s === 'surface-status'
        && record.transport === 'connected'
        && record.sessionOpen === true
        && record.openSessionId === sessionId
        && typeof record.generationId === 'number'
        && record.generationId > generationBefore,
      'the replacement Connection generation under the same Session id')
    expect(replaced.host?.instanceId, 'the replacement generation is the same authenticated Host').toBe(
      beforeStatus.host?.instanceId)
    expect(replaced.pid, 'the replacement generation keeps the same business process').toBe(beforeStatus.pid)

    await observation.waitFor(frames => {
      const scopes = liveTranscriptScopes(frames)
      return scopes.length === 1
        && scopes[0] !== oldScope
        && transcriptTexts(frames, scopes[0]!).some(text => text.includes(prompt))
        && transcriptTexts(frames, scopes[0]!).some(text => text.includes('long-turn answer 1'))
    }, 'the new binding projection reaches the observer under a new source identity')
    await observation.pump()

    const frames = observation.frames
    // The observed window closes after the new scope carries the answer: the
    // rollover re-fold is ONE projection commit (the new folder is read
    // synchronously by the next repaint, so the retired fold is unreachable),
    // and every later captured frame is a status/dock refresh or input echo.
    // The per-frame assertions below still reject any old-scope op that landed
    // before this window closed.
    const states = frames.map((_, index) => liveTranscriptScopes(frames.slice(0, index + 1)))
    for (const state of states) {
      expect(state.length, 'a live TSP state never mixes old-owner and new-scope rows').toBeLessThanOrEqual(1)
    }
    const sequence = states.map(state => state[0]).filter((scope): scope is string => scope !== undefined)
    const newScope = sequence.at(-1)!
    expect(newScope, 'the replacement binding establishes a different source identity').not.toBe(oldScope)
    expect(sequence[0], 'the pre-rollover projection starts in the old scope').toBe(oldScope)
    const frameTransition = states.findIndex(state => state[0] === newScope)
    const transition = sequence.indexOf(newScope)
    expect(frameTransition, 'the new scope appears in a wire frame').toBeGreaterThanOrEqual(frameBoundary)
    expect(sequence.slice(transition).every(scope => scope === newScope),
      'no old-owner frame returns to the new scope').toBe(true)
    expect(sequence.slice(0, transition).every(scope => scope === oldScope),
      'no new-scope frame exists before the Connection rollover').toBe(true)
    const oldPrefix = `main.${oldScope}-`
    const newPrefix = `main.${newScope}-`
    for (const frame of frames.slice(frameTransition + 1)) {
      const serialized = JSON.stringify(frame.ops)
      expect(serialized.includes(oldPrefix), 'no later frame addresses the retired scope').toBe(false)
      for (const match of serialized.matchAll(/main\.(s\d+)-/gu)) {
        expect(`s${match[1]}`, 'every post-transition transcript op targets the new scope').toBe(newScope)
      }
    }
    let answerSeen = false
    for (let index = frameTransition; index < frames.length; index += 1) {
      const stateTexts = transcriptTexts(frames.slice(0, index + 1), newScope)
      expect(stateTexts.filter(text => text.includes(prompt)),
        `frame ${String(index)} keeps one prompt row in the new scope`).toHaveLength(1)
      if (stateTexts.some(text => text.includes('long-turn answer 1'))) answerSeen = true
      if (answerSeen) {
        expect(stateTexts.some(text => text.includes('long-turn answer 1')),
          `frame ${String(index)} keeps the new binding's answer row`).toBe(true)
      }
    }
    const finalTexts = transcriptTexts(frames, newScope)
    expect(finalTexts.filter(text => text.includes(prompt)), 'the new scope projects the prompt once').toHaveLength(1)
    expect(finalTexts.filter(text => text.includes('long-turn answer 1')),
      'the new scope projects the offline answer once').toHaveLength(1)
    expect(foldWireNodes(frames).some(node => node.id.startsWith(newPrefix) && wireText(node).includes(prompt)),
      'the prompt belongs to the new identity namespace').toBe(true)

    await client.signal('SIGTERM')
    const exit = await client.waitForExit(120_000)
    expect(exit, 'the TSP Client exits normally after the rollover').toMatchObject({ code: 0, signal: null })
    await client.close()
    await scene.stopHost(host)
  } catch (error) {
    primary = error
    throw error
  } finally {
    try {
      await scene.dispose()
    } catch (cleanupError) {
      if (primary !== undefined) {
        throw new AggregateError([primary, cleanupError], 'TSP projection rollover test failed and Scene cleanup failed')
      }
      throw new AggregateError([cleanupError], 'the TSP projection rollover test passed but Scene cleanup failed')
    }
  }
})
