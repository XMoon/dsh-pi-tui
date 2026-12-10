/**
 * The official Direct Host -> Composer -> Agent -> production TSP Main chain.
 * Only the fixture model endpoint is scripted; the Client pane is SDK-scripted,
 * so this proves application wire behavior rather than real Tern pixels.
 */
import assert from 'node:assert/strict'
import { test } from 'vitest'
import { createDirectTspFixture, waitFor, waitForInputDelivery } from '../support/direct-tsp-fixture.ts'
import { surfaceNodes } from '../support/tsp-picker-wire.ts'

test('real Direct Composer turns keep earlier loaded Users mounted in the same TSP Main', { timeout: 300_000 }, async (t) => {
  const { testLifecycle } = await import('../support/temp-lifecycle.ts')
  const life = testLifecycle({ after: t.onTestFinished })
  const fixture = await createDirectTspFixture(life, {
    tuiConfig: { displayPreset: 'full' },
    deltas: ['direct continuous reply'],
  })
  const promptRecords: Array<{
    readonly sessionId: string
    readonly message: unknown
    readonly outcome: { readonly kind: string }
    readonly sessionEvents: () => readonly { readonly type: string; readonly data?: unknown }[]
  }> = []
  const recorder = fixture.recordPrompts(call => { promptRecords.push(call) })
  const inline = () => fixture.pane.openSurfaces().find(surface => surface.mode === 'inline')?.id
  const nodes = () => {
    const sf = inline()
    return sf === undefined ? [] : surfaceNodes(fixture.pane, sf)
  }
  const userNodes = () => nodes().filter(node => node.k === 'message' && node.p.role === 'dsh.transcript.user')
  const assistantNodes = () => nodes().filter(node => node.p.role === 'dsh.transcript.assistant')
  const textOf = (node: ReturnType<typeof surfaceNodes>[number]): string =>
    nodes().filter(current => current.id === node.id || current.id.startsWith(node.id + '.'))
      .map(current => typeof current.p.text === 'string' ? current.p.text : '').join(' ')
  try {
    await waitForInputDelivery(fixture.pane)
    await waitFor('the production inline Surface opens', () => fixture.pane.openSurfaces().length === 1, 20_000)
    assert.equal(fixture.pane.openSurfaces().length, 1, 'the production renderer owns one SDK surface')
    const surfaceId = inline()
    assert.ok(surfaceId, 'the one surface is the native Main')

    const submit = async (ordinal: number): Promise<void> => {
      const marker = `DIRECT-CONT-${String(ordinal).padStart(2, '0')}`
      fixture.pane.input.type(marker)
      await waitFor(`the production Composer holds ${marker}`, () =>
        nodes().find(node => node.id === 'dock.composer')?.p.text === marker, 25_000)
      assert.equal(recorder.calls(), ordinal - 1, `${marker} has not been written before Enter`)
      fixture.pane.input.type('\r')
      await waitFor(`the real Direct writer settles ${marker}`, () =>
        recorder.calls() === ordinal && promptRecords.length === ordinal, 30_000)
      const record = promptRecords[ordinal - 1]!
      assert.ok(JSON.stringify(record.message).includes(marker), `${marker} is present in the settled production writer message`)
      assert.equal(record.outcome.kind, 'committed', `${marker} commits through the Direct writer`)
      if (ordinal > 1) assert.equal(record.sessionId, promptRecords[0]!.sessionId, 'every prompt addresses the same Direct Session')
      await waitFor(`the official turn/end for ${marker}`, () => record.sessionEvents().some(event =>
        event.type === 'turn/end' && (event.data as { readonly turn?: number } | undefined)?.turn === ordinal), 30_000)
      await waitFor(`${marker} and its settled answer mounted in the current SDK Main`, () =>
        userNodes().filter(node => textOf(node).includes(marker)).length === 1
          && assistantNodes().filter(node => textOf(node).includes('direct continuous reply')).length === ordinal, 30_000)
    }

    for (let ordinal = 1; ordinal <= 25; ordinal += 1) await submit(ordinal)

    let users = userNodes()
    assert.equal(users.length, 25, 'the current Main contains every submitted User message')
    assert.equal(new Set(users.map(node => node.id)).size, 25, 'each User message has one distinct SDK node id')
    for (const marker of ['DIRECT-CONT-01', 'DIRECT-CONT-13', 'DIRECT-CONT-25']) {
      assert.equal(users.filter(node => textOf(node).includes(marker)).length, 1,
        `${marker} is mounted exactly once in the live node set`)
    }
    assert.ok(!nodes().some(node => typeof node.p.text === 'string' && node.p.text.includes('Earlier turns')),
      'the TSP Main has no synthetic window summary')

    const earliest = users.find(node => textOf(node).includes('DIRECT-CONT-01'))!
    const framesBeforeAppend = fixture.pane.frames().length
    await submit(26)
    users = userNodes()
    assert.equal(users.length, 26, 'the next real Agent turn appends to the same Main')
    assert.equal(users.find(node => textOf(node).includes('DIRECT-CONT-01'))?.id, earliest.id,
      'the earliest User retains its SDK node id after the 26th turn')
    assert.equal(assistantNodes().filter(node => textOf(node).includes('direct continuous reply')).length, 26,
      'the 26th official Agent response reaches the same Main')
    const earliestMutations = fixture.pane.frames().slice(framesBeforeAppend).flatMap(frame => frame.ops)
      .filter(op => (op[0] === 'del' && op[1] === earliest.id)
        || (op[0] === 'move' && op.some(value => value === earliest.id)))
    assert.equal(earliestMutations.length, 0, 'the 26th turn neither deletes nor moves the earliest User node')
    assert.equal(recorder.calls(), 26, 'each Composer submission produced one settled Writer call')
    assert.equal(fixture.modelCalls(), 26, 'each committed turn reached the scripted model exactly once')
    assert.deepEqual(fixture.pane.openSurfaces().map(surface => surface.id), [surfaceId],
      'the sequence keeps the original SDK surface')
  } finally {
    recorder.detach()
    // Bounded lifecycle settlement releases the fixture's Host fibers, Session and SDK pane.
    await fixture.settle()
  }
})
