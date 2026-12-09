/**
 * PR3-B B2: the command/shell admission matrix on the OFFICIAL Direct
 * composition (see `support/direct-tsp-fixture.ts` — REAL Host services, REAL
 * live Agents, only the model scripted).
 *
 * Cases: the genuine Host-same-name winner keeps its Host sink; a failing Host
 * command rolls the draft back through the real controller; a refused `!` line
 * leaves the input-history store untouched (with an accepted prompt as the
 * positive control for the same store).
 *
 * @module @xmoon76/dsh-pi-tui/tern-tsp-direct-admission.test
 */

import assert from 'node:assert/strict'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { createDirectTspFixture, directSettle, waitFor, waitForInputDelivery, type DirectTspFixture } from '../support/direct-tsp-fixture.ts'
import { pickerNode, wireNodes, wireTextPerFrame } from '../support/tsp-picker-wire.ts'

/** Every history file written under the fixture's isolated DSH home. */
function historyFiles(workRoot: string): string[] {
  const dir = join(workRoot, 'user-history')
  if (!existsSync(dir)) return []
  return readdirSync(dir).filter(name => name.endsWith('.jsonl')).map(name => join(dir, name))
}

/**
 * Wait until the composer HAS the text.
 *
 * The composer holding the text is the completion signal for a typed line:
 * the Enter that follows needs the draft, and the draft is the composer's
 * own fact on the wire. A fixed settle after the typing only guessed how
 * long the hand-off takes.
 */
async function awaitComposer(fixture: DirectTspFixture, text: string): Promise<void> {
  await waitFor(`the composer to hold ${JSON.stringify(text)}`, () =>
    latestComposerText(fixture.pane.output.text()) === text, 25_000)
}

/**
 * Every text the CURRENT wire carries.
 *
 * `wireNodes()` returns the FLAT live-node set, and its nested `c` arrays
 * are the snapshots the node was added with — a `del` removes the child from
 * the live set WITHOUT pruning the parent's snapshot, so a recursive walk
 * would report a DELETED row as current. Reading each live node's own
 * `p.text` once is the current tree.
 */
function renderedLines(fixture: DirectTspFixture): string[] {
  return wireNodes(fixture.pane)
    .map(node => node.p.text)
    .filter((text): text is string => typeof text === 'string' && text !== '')
}

/** The latest controlled editor text on the wire for `dock.composer`. */
function latestComposerText(wire: string): string | undefined {
  let text: string | undefined
  let seen = false
  for (const match of wire.matchAll(/\u001b_tsp;f;([\s\S]*?)\u001b\\/g)) {
    const frame = JSON.parse(match[1]!) as { ops: unknown[][] }
    for (const op of frame.ops) {
      if (op[0] === 'add') {
        const node = op[4] as { c?: Array<{ id?: string; p?: { text?: string } }> } | undefined
        const editor = node?.c?.find(child => child.id === 'dock.composer')
        if (editor?.p?.text !== undefined) text = editor.p.text
        seen = true
      } else if (op[0] === 'set' && op[1] === 'dock.composer' && (op[2] as { text?: string }).text !== undefined) {
        text = (op[2] as { text: string }).text
      } else if (op[0] === 'text' && op[1] === 'dock.composer') {
        text = op[2] === 'append' ? (text ?? '') + (op[3] as string) : (op[3] as string)
      }
    }
  }
  return seen ? text : undefined
}

test('a GENUINE Host command with a TUI builtin name keeps its Host sink', async (t) => {
  const { testLifecycle } = await import('../support/temp-lifecycle.ts')
  const life = testLifecycle(t)
  const calls: string[] = []
  // `/settings` is BOTH a TUI builtin (PiTui panel, refused on TSP) and, here, a
  // genuine Host command. The authoritative catalog must win: the TSP builtin
  // gate must not capture a Host-owned line, and the Host SINK must run.
  const fixture = await createDirectTspFixture(life, {
    hostCommands: [{
      name: 'settings',
      description: 'Host-owned settings',
      definitionId: 'host-settings-def',
      handler: (invocation) => { calls.push(invocation.rawInput); return { kind: 'success', text: 'host settings ran' } },
    }],
  })
  try {
    await waitForInputDelivery(fixture.pane)
    fixture.pane.input.type('/settings')
    await awaitComposer(fixture, '/settings')
    fixture.pane.input.type('\r')
    await waitFor('the Host command sink', () => calls.length > 0, 25_000)
    assert.equal(calls.length, 1, 'the genuine Host command handler ran exactly once')
    assert.ok(!fixture.pane.output.text().includes('not available in TSP'),
      'a Host-owned /settings is NOT refused by the TSP builtin gate')
  } finally {
    await fixture.settle()
  }
})

test('installed Session Browser capability never captures Host-owned command names', async (t) => {
  const { testLifecycle } = await import('../support/temp-lifecycle.ts')
  const life = testLifecycle(t)
  const names = ['sessions', 'resume', 'search']
  const calls: string[] = []
  const fixture = await createDirectTspFixture(life, {
    sessionBrowser: true,
    hostCommands: names.map((name) => ({
      name,
      description: `Host-owned ${name}`,
      definitionId: `host-${name}-def`,
      handler: () => { calls.push(name); return { kind: 'success', text: `Host ${name} ran` } },
    })),
  })
  try {
    await waitForInputDelivery(fixture.pane)
    for (const name of names) {
      fixture.pane.input.type(`/${name}`)
      await awaitComposer(fixture, `/${name}`)
      fixture.pane.input.type('\r')
      await waitFor(`the genuine Host /${name} sink`, () => calls.length === names.indexOf(name) + 1, 25_000)
    }
    assert.deepEqual(calls, names, 'all same-name Host handlers retain authoritative precedence')
    assert.equal(pickerNode(fixture.pane, 'session-browser-'), undefined,
      'Host-origin commands never open or capture a native Session Browser')
    assert.ok(!fixture.pane.output.text().includes('not available in TSP'),
      'the native capability gate does not refuse Host-origin winners')
  } finally {
    await fixture.settle()
  }
})

test('/sessions without a negotiated Browser is refused and restores the draft', async (t) => {
  const { testLifecycle } = await import('../support/temp-lifecycle.ts')
  const life = testLifecycle(t)
  const fixture = await createDirectTspFixture(life, { sessionBrowser: false })
  const sessions = fixture.ctx.get('sessions') as unknown as { list(): unknown[] }
  const sessionsBefore = sessions.list().length
  try {
    await waitForInputDelivery(fixture.pane)
    fixture.pane.input.type('/sessions')
    await awaitComposer(fixture, '/sessions')
    assert.equal(latestComposerText(fixture.pane.output.text()), '/sessions',
      'the command draft is present before submission')
    fixture.pane.input.type('\r')
    await waitFor('the unsupported Session Browser refusal', () =>
      fixture.pane.output.text().includes('not available in TSP'), 25_000)
    const wire = fixture.pane.output.text()
    assert.equal(latestComposerText(wire), '/sessions',
      'the unsupported native command restores its original draft')
    assert.equal(pickerNode(fixture.pane, 'session-browser-'), undefined,
      'missing Browser capability never opens a native picker')
    assert.equal(sessions.list().length, sessionsBefore,
      'the refused command creates no Session')
    assert.equal(fixture.modelCalls(), 0, 'the refused command never reaches the model')
  } finally {
    await fixture.settle()
  }
})

test('a FAILING Host command rolls the draft back into the composer', async (t) => {
  const { testLifecycle } = await import('../support/temp-lifecycle.ts')
  const life = testLifecycle(t)
  let handlerCalls = 0
  const fixture = await createDirectTspFixture(life, {
    hostCommands: [{
      name: 'failing',
      description: 'Always fails',
      definitionId: 'host-failing-def',
      handler: () => { handlerCalls += 1; return { kind: 'error', text: 'the command failed on purpose' } },
    }],
  })
  // The exact-once writer witness (shared shape with the L6 case): a rejected
  // command line must produce ZERO prompt writes.
  const recorder = fixture.recordPrompts(() => {})
  try {
    // The tty becoming DELIVERABLE is the runner's readiness signal: an
    // input event delivered before the SDK attaches its listener is DROPPED,
    // so a fixed startup sleep only raced the handshake.
    await waitForInputDelivery(fixture.pane)
    fixture.pane.input.type('/failing')
    await awaitComposer(fixture, '/failing')
    assert.equal(latestComposerText(fixture.pane.output.text()), '/failing')
    // NEGATIVE CONTROLS: the producer facts are all zero before the gesture —
    // so the post-gesture waits below can only be satisfied by the submit
    // actually dispatching (the round-3 fake-green: an input boundary that
    // swallows Enter leaves these at zero and FAILS this test).
    assert.equal(handlerCalls, 0, 'the Host handler has not run before the gesture')
    assert.equal(recorder.calls(), 0, 'no prompt write before the gesture')
    fixture.pane.input.type('\r')
    // STEP 1 — the submission really dispatched: the REAL Host sink ran
    // exactly once (a producer fact, not a pane substring). This is the
    // load-bearing anti-fake-green anchor: the review's mutation (the input
    // boundary swallowing Enter) leaves `handlerCalls` at 0 and fails HERE —
    // the old test's predicates were all satisfied by the never-submitted
    // draft still sitting in the composer.
    await waitFor('the failing Host command to run', () => handlerCalls === 1, 25_000)
    assert.equal(handlerCalls, 1, 'the failing Host command ran exactly once')
    // STEP 2 — the real controller RESTORED the failed line into the LIVE
    // composer (never a stale snapshot). The §3.4 snapshot→clear ordering is
    // internal to the submit gesture (the clear and a synchronous restore may
    // coalesce into one rendered frame), so the DISCRIMINATIVE state fact is
    // the restored-live-draft itself.
    await waitFor('the draft rollback', () => latestComposerText(fixture.pane.output.text()) === '/failing', 25_000)
    assert.equal(latestComposerText(fixture.pane.output.text()), '/failing',
      'the failed command line is live draft content again')
    // STEP 3 — the refusal wrote NOTHING through the session writer and
    // started NO model turn (a failed Host command is never a prompt).
    assert.equal(recorder.calls(), 0, 'a failed Host command never writes a session prompt')
    assert.equal(fixture.modelCalls(), 0, 'a failed Host command never starts a model turn')
    recorder.detach()
  } finally {
    recorder.detach()
    await fixture.settle()
  }
})

test('a refused `!` line writes NO input-history row (accepted prompt does)', async (t) => {
  const { testLifecycle } = await import('../support/temp-lifecycle.ts')
  const life = testLifecycle(t)
  const fixture = await createDirectTspFixture(life, { deltas: ['ok'] })
  try {
    await waitForInputDelivery(fixture.pane)
    // A refused user-shell line: the refusal sits BEFORE any history write.
    fixture.pane.input.type('!echo hi')
    await awaitComposer(fixture, '!echo hi')
    fixture.pane.input.type('\r')
    await waitFor('the shell refusal', () =>
      fixture.pane.output.text().includes('User-shell UI is not available in TSP'), 25_000)
    assert.deepEqual(historyFiles(fixture.workRoot), [],
      'the refused `!` line wrote no history row')
    // The refusal RESTORED the line into the composer, so clear it first — an
    // appended prompt would otherwise submit `!echo hian accepted prompt` and
    // take the shell branch again (which is itself the rollback working).
    assert.equal(latestComposerText(fixture.pane.output.text()), '!echo hi',
      'the refused line was restored into the composer')
    for (let index = 0; index < '!echo hi'.length; index += 1) fixture.pane.input.type('\x7f')
    // The composer being EMPTY is the completion signal for the backspaces:
    // a fixed settle only guessed how long the editor took to apply them.
    await waitFor('the composer to clear', () =>
      latestComposerText(fixture.pane.output.text()) === '', 25_000)
    assert.equal(latestComposerText(fixture.pane.output.text()), '', 'the composer is clear again')
    // POSITIVE CONTROL for the same store: an accepted prompt DOES persist a row,
    // so the empty result above is a real refusal, not a missing store.
    fixture.pane.input.type('an accepted prompt')
    await awaitComposer(fixture, 'an accepted prompt')
    fixture.pane.input.type('\r')
    await waitFor('the history row', () => historyFiles(fixture.workRoot).length > 0, 25_000)
    // Assert on the PARSED records, not a substring: the accepted prompt's own
    // text could legitimately contain anything.
    const records = historyFiles(fixture.workRoot)
      .flatMap(file => readFileSync(file, 'utf8').trim().split('\n'))
      .filter(line => line !== '')
      .map(line => JSON.parse(line) as { content?: unknown })
    const contents = records.map(record => String(record.content ?? ''))
    assert.ok(contents.some(content => content.includes('an accepted prompt')),
      'the accepted prompt is in the history store')
    assert.ok(!contents.some(content => content === '!echo hi'),
      'the refused shell line is NOT in the history store as its own record')
  } finally {
    await fixture.settle()
  }
})

// ── The running-turn busy preference (queue vs steer) ───────────────────────

/** The ACCELERATED chord's kitty encoding — already proven to parse to the
 * `accelerated` submit gesture on the TSP path (tern-tsp-editor-input). */
const CTRL_ENTER = '\u001b[13;5u'

for (const busyEnter of ['queue', 'steer'] as const) {
  for (const gesture of ['enter', 'accelerated'] as const) {
    test(`a ${gesture === 'enter' ? 'plain Enter' : 'Ctrl+Enter'} into a RUNNING turn takes the ${gesture === 'enter' ? 'configured' : 'OPPOSITE'} busyEnter=${busyEnter}`, async (t) => {
      const { testLifecycle } = await import('../support/temp-lifecycle.ts')
      const life = testLifecycle(t)
      let releaseStream!: () => void
      const held = new Promise<void>(resolve => { releaseStream = resolve })
      const promptCalls: Array<{ readonly mode: 'queue' | 'steer'; readonly message: unknown; readonly outcome: { readonly kind: string } }> = []
      const fixture = await createDirectTspFixture(life, {
        deltas: ['LATE-REPLY'],
        streamHold: () => held,
        // The SAME volatile authority `applyRunner` reads: the busy preference
        // under test is the real configured one, not a stand-in.
        tuiConfig: { busyEnter },
      })
      const recorder = fixture.recordPrompts(call => { promptCalls.push(call) })
      try {
        await waitForInputDelivery(fixture.pane)
        // Start a real turn; its model stream is HELD so the turn stays running.
        fixture.pane.input.type('first prompt')
        await awaitComposer(fixture, 'first prompt')
        // The baseline MUST precede the submission: `stream()` counts the call
        // the moment it runs, so a baseline read after Enter can already contain
        // this request and the `>` comparison would never fire. TSP-7 PR-A
        // retired the dock banner, so the turn is observed through the
        // AUTHORITATIVE fact — this real model request.
        const modelCallsBefore = fixture.modelCalls()
        fixture.pane.input.type('\r')
        await waitFor('the real model request to start', () => fixture.modelCalls() > modelCallsBefore, 25_000)
        await waitFor('the first settled prompt', () => recorder.calls() === 1 && promptCalls.length === 1, 25_000)
        assert.equal(promptCalls.length, recorder.calls(), 'the settled records and the count agree (a settled-only recorder)')
        const beforeSettled = recorder.calls()
        // The second submission while the turn runs, with the chosen gesture.
        fixture.pane.input.type('second prompt')
        await awaitComposer(fixture, 'second prompt')
        fixture.pane.input.type(gesture === 'enter' ? '\r' : CTRL_ENTER)
        // The AUTHORITATIVE delivery: wait for THE SECOND WRITE'S OWN SETTLED
        // RECORD (index `beforeSettled` — never `at(-1)` of a possibly-still
        // warm-up-only tail), then assert on THAT record: its prepared
        // message identifies the second submission, its mode is the
        // web-parity delivery (Enter = the preference, the accelerated chord
        // = its OPPOSITE) and its outcome is the ORIGINAL's (a delayed
        // rejection surfaces here and FAILS the committed assertion — the
        // round-4 fake-green shape).
        await waitFor(`the busy ${gesture} delivery to SETTLE`,
          () => promptCalls.length === beforeSettled + 1 && recorder.calls() === beforeSettled + 1, 25_000)
        const second = promptCalls[beforeSettled]!
        assert.ok(JSON.stringify(second.message).includes('second prompt'),
          'the settled record under assertion IS the second submission (identified by its prepared message)')
        const expected: 'queue' | 'steer' = gesture === 'enter'
          ? busyEnter
          : busyEnter === 'queue' ? 'steer' : 'queue'
        assert.equal(second.mode, expected,
          `${gesture} into a running turn delivered as ${expected} (busyEnter=${busyEnter})`)
        assert.equal(second.outcome.kind, 'committed', 'the busy delivery settled committed')
        assert.equal(promptCalls.length, beforeSettled + 1, 'exactly ONE settled write for the second submission (no double-send)')
        // The pending delivery row is the POSITIVE completion signal: the
        // CURRENT wire must carry the second submission's row.
        await waitFor('the pending delivery row to be painted', () =>
          renderedLines(fixture).some(line => line.includes('second prompt')), 25_000)
        // The UNIQUENESS is a NEGATIVE guarantee, and "not yet" is not
        // "never": a late authoritative occurrence of the same request would
        // paint a SECOND row after the first one landed, and a row that is
        // painted and later RETRACTED would be gone from the final live set
        // again. So the observation covers EVERY frame the window produced,
        // not only the last one, and the window keeps the bound the original
        // fixed wait had.
        await directSettle(1_000)
        for (const state of wireTextPerFrame(fixture.pane)) {
          const rows = state.filter(line => line.includes('second prompt'))
          // AT MOST one row in EVERY frame: the row may not have arrived yet
          // (zero frames), but a frame that carries a SECOND row for the same
          // submission is the regression, and a row that is painted and later
          // retracted would be invisible in the final live set.
          assert.ok(rows.length <= 1,
            `at most ONE pending delivery row for the second submission in every frame:\n${rows.join('\n')}`)
          // The row's MODE is checked in EVERY frame too, not only in the
          // last one. The local echo and the authoritative occurrence are two
          // producers of the same request: a local echo painted with the
          // WRONG placement and then REPLACED by the authoritative row would
          // pass a uniqueness check and a last-frame mode check, and the
          // wrong mode would have been on the screen.
          const frameQueue = rows.filter(line => line.includes('queued (followup)')).length
          const frameSteering = rows.filter(line => line.includes('steering')).length
          assert.ok(frameQueue <= (expected === 'queue' ? 1 : 0),
            `at most ${expected === 'queue' ? 'one queue' : 'no queue'} row for the second submission in every frame:\n${rows.join('\n')}`)
          assert.ok(frameSteering <= (expected === 'steer' ? 1 : 0),
            `at most ${expected === 'steer' ? 'one steering' : 'no steering'} row for the second submission in every frame:\n${rows.join('\n')}`)
        }
        const pendingRows = renderedLines(fixture)
          .filter(line => line.includes('second prompt'))
        // The row's own MODE is the delivery the case asserts above, and both
        // markers are checked: a next-turn (`queue`) delivery renders the
        // queue row and NO steering row, and a next-step (`steer`) delivery
        // renders the steering row. Checking only one of them would let a
        // row carry the WRONG marker (or both) and still pass.
        const queueMarkers = pendingRows.filter(line => line.includes('queued (followup)')).length
        const steeringMarkers = pendingRows.filter(line => line.includes('steering')).length
        assert.equal(queueMarkers, expected === 'queue' ? 1 : 0,
          `the second submission renders ${expected === 'queue' ? 'the queue row' : 'no queue row'}:\n${pendingRows.join('\n')}`)
        assert.equal(steeringMarkers, expected === 'steer' ? 1 : 0,
          `the second submission renders ${expected === 'steer' ? 'the steering row' : 'no steering row'}:\n${pendingRows.join('\n')}`)
        releaseStream()
        recorder.detach()
      } finally {
        releaseStream()
        recorder.detach()
        await fixture.settle()
      }
    })
  }
}

// ── Cancellation while a real turn runs ─────────────────────────────────────

test('Esc during a RUNNING turn cancels the turn through the existing path (no exit)', async (t) => {
  const { testLifecycle } = await import('../support/temp-lifecycle.ts')
  const life = testLifecycle(t)
  let releaseStream!: () => void
  const held = new Promise<void>(resolve => { releaseStream = resolve })
  let exited = false
  const fixture = await createDirectTspFixture(life, {
    deltas: ['NEVER-REACHED'],
    streamHold: () => held,
    appExit: () => { exited = true },
  })
  try {
    await waitForInputDelivery(fixture.pane)
    fixture.pane.input.type('cancel me')
    await awaitComposer(fixture, 'cancel me')
    // The baseline MUST precede the submission: `stream()` counts the call the
    // moment it runs, so a baseline read after Enter can already contain this
    // request and the `>` comparison would never fire. TSP-7 PR-A retired the
    // dock banner, so the turn is observed through this real model request.
    const modelCallsBefore = fixture.modelCalls()
    fixture.pane.input.type('\r')
    await waitFor('the real model request to start', () => fixture.modelCalls() > modelCallsBefore, 25_000)
    // Escape maps to the EXISTING application cancel path (never an exit).
    // The authoritative observation is the LIVE MODEL REQUEST: the control
    // admission (Esc → onCancel → SessionRuntime.interrupt → the exact Agent
    // cancel with keepInbox) must abort it.
    fixture.pane.input.type('\u001b')
    await waitFor('the live model request to observe the cancel', () => fixture.cancellations() >= 1, 25_000)
    assert.ok(fixture.cancellations() >= 1,
      'Esc cancelled the running turn through the existing path (the model request was aborted)')
    assert.equal(exited, false, 'cancelling a running turn never exits the TUI')
    const wire = fixture.pane.output.text()
    assert.ok(!wire.includes('NEVER-REACHED'),
      'the cancelled turn never delivered the held model output')
  } finally {
    releaseStream()
    await fixture.settle()
  }
})

test('a FAILING session control cancel surfaces a renderer-neutral indeterminate notice (never an exit)', async (t) => {
  // The cancel-ERROR qualification under the control admission: a Busy Esc
  // reaches SessionRuntime.interrupt -> the exact Direct owner cancel. A
  // throwing Agent cancel is a dispatched-but-unproven result, so the
  // user-shell owner must settle it as `indeterminate` through the
  // RENDERER-NEUTRAL notice sink (the TSP dock seam) and the TUI must stay up.
  const { testLifecycle } = await import('../support/temp-lifecycle.ts')
  const life = testLifecycle(t)
  let releaseStream!: () => void
  const held = new Promise<void>(resolve => { releaseStream = resolve })
  let exited = false
  const fixture = await createDirectTspFixture(life, {
    deltas: ['NEVER-REACHED'],
    streamHold: () => held,
    appExit: () => { exited = true },
  })
  const failureMessage = 'the session refuses cancellation right now'
  let restoreCancel: (() => void) | undefined
  try {
    await waitForInputDelivery(fixture.pane)
    fixture.pane.input.type('cancel failure case')
    await awaitComposer(fixture, 'cancel failure case')
    // The baseline MUST precede the submission: `stream()` counts the call the
    // moment it runs, so a baseline read after Enter can already contain this
    // request and the `>` comparison would never fire. TSP-7 PR-A retired the
    // dock banner, so the turn is observed through this real model request.
    const modelCallsBefore = fixture.modelCalls()
    fixture.pane.input.type('\r')
    await waitFor('the real model request to start', () => fixture.modelCalls() > modelCallsBefore, 25_000)
    // Inject the backend failure at the REAL Direct Agent boundary: the exact
    // Agent's cancel throws, so the retirement adapter returns `indeterminate`.
    const agents = fixture.ctx.get('agents') as unknown as {
      list(): Array<{ cancel(...args: unknown[]): void }>
    }
    const agent = agents.list()[0]
    assert.ok(agent, 'the live Direct Agent must exist')
    const originalCancel = agent.cancel
    agent.cancel = () => { throw new Error(failureMessage) }
    restoreCancel = () => { agent.cancel = originalCancel }
    fixture.pane.input.type('\u001b')
    await waitFor('the indeterminate cancel notice', () =>
      fixture.pane.output.text().includes('session cancellation result is indeterminate'), 25_000)
    assert.ok(fixture.pane.output.text().includes('session cancellation result is indeterminate'),
      'the failed control cancel surfaced the renderer-neutral indeterminate notice')
    assert.equal(exited, false, 'a failed cancel never exits the TUI')
  } finally {
    restoreCancel?.()
    releaseStream()
    await fixture.settle()
  }
})

// ── The CLIENT-EXTENSION command family ─────────────────────────────────────

test('a registered extension contribution runs (never refused by the TSP builtin gate)', async (t) => {
  const { testLifecycle } = await import('../support/temp-lifecycle.ts')
  const life = testLifecycle(t)
  const calls: string[] = []
  const fixture = await createDirectTspFixture(life, {
    sessionBrowser: true,
    extensionCommands: [{
      id: 'ext-probe',
      name: 'extprobe',
      description: 'An extension contribution',
      sessionless: true,
      handler: () => { calls.push('extprobe'); return { kind: 'success', text: 'ext ran' } },
    }],
  })
  try {
    await waitForInputDelivery(fixture.pane)
    fixture.pane.input.type('/extprobe')
    await awaitComposer(fixture, '/extprobe')
    fixture.pane.input.type('\r')
    await waitFor('the extension contribution handler', () => calls.length > 0, 25_000)
    assert.deepEqual(calls, ['extprobe'], 'the registered extension contribution ran exactly once')
    assert.ok(!fixture.pane.output.text().includes('not available in TSP'),
      'a client-extension command is NOT refused by the TSP TUI-builtin gate')
    assert.equal(pickerNode(fixture.pane, 'session-browser-'), undefined,
      'the mounted Session Browser capability does not capture the extension route')
  } finally {
    await fixture.settle()
  }
})

// ── The advertised-miss path (a name the standing catalog promised) ─────────

test('an advertised Skill that is gone at execution is consumed with an explicit error, never a plain message or a TSP refusal', async (t) => {
  const { testLifecycle } = await import('../support/temp-lifecycle.ts')
  const life = testLifecycle(t)
  // The GENUINE "advertised at submit, missing at execution" shape: the provider
  // still ADVERTISES the name to the composer (`list()`), while `get()` can no
  // longer resolve it once the Session is created. The TUI keeps its own wrapper
  // for an advertised Skill (it no longer collides with the Direct self-mirror),
  // so the wrapper owns the line and reports the truthful failure itself: the
  // submitted line is consumed — never re-sent to the model as a plain message —
  // and never mislabelled as an unsupported TSP TUI builtin. The advertised-miss
  // notice route belongs to names the TUI's own catalog does not own and stays
  // covered by `test/app/submit-hot-path.vitest.ts`.
  const fixture = await createDirectTspFixture(life, {
    deltas: ['UNUSED'],
    skills: [{ name: 'fixture-skill', description: 'A fixture skill', body: 'Do the fixture thing.', unresolved: true }],
  })
  try {
    await waitForInputDelivery(fixture.pane)
    fixture.pane.input.type('/fixture-skill')
    await awaitComposer(fixture, '/fixture-skill')
    fixture.pane.input.type('\r')
    await waitFor('the explicit error for the vanished Skill', () =>
      fixture.pane.output.text().includes('unknown skill'), 25_000)
    const wire = fixture.pane.output.text()
    assert.ok(wire.includes('fixture-skill'), 'the error names the submitted line')
    assert.ok(!wire.includes('UNUSED'),
      'the consumed line never reaches the model as a plain user message')
    assert.ok(!wire.includes('not available in TSP'),
      'a vanished advertised Skill is never mislabelled as an unsupported TSP TUI builtin')
  } finally {
    await fixture.settle()
  }
})

test('a resolvable Skill invocation keeps its agent-facing route while Browser capability is mounted', async (t) => {
  const { testLifecycle } = await import('../support/temp-lifecycle.ts')
  const life = testLifecycle(t)
  // A real non-colliding Skill invocation exercises the production classifier
  // and command plane with the native Browser capability live.
  const fixture = await createDirectTspFixture(life, {
    sessionBrowser: true,
    deltas: ['skill turn ran'],
    skills: [{ name: 'fixture-skill', description: 'A fixture skill', body: 'Do the fixture thing.' }],
  })
  try {
    await waitForInputDelivery(fixture.pane)
    fixture.pane.input.type('/fixture-skill')
    await awaitComposer(fixture, '/fixture-skill')
    fixture.pane.input.type('\r')
    await waitFor('the skill invocation to reach the model', () =>
      fixture.pane.output.text().includes('skill turn ran'), 25_000)
    const wire = fixture.pane.output.text()
    assert.ok(!wire.includes('unknown skill'), 'the resolvable Skill must not fail')
    assert.ok(!wire.includes('is not available in the created session'),
      'the Skill wrapper stays on its real agent-facing route')
    assert.ok(!wire.includes('not available in TSP'), 'the Browser builtin gate does not refuse a Skill wrapper')
    assert.equal(pickerNode(fixture.pane, 'session-browser-'), undefined,
      'the Skill invocation does not open the Session Browser')
  } finally {
    await fixture.settle()
  }
})
