/**
 * TSP-7 Welcome D on the REAL Direct composition: the Host blank authority, the
 * registered `/sessions` command and the guarded switch, closed end to end.
 *
 * This is the L6 lane for the Welcome: the real Host service composition and
 * live Agents, the REAL TUI runner in its Direct branch, the REAL command
 * registry, the REAL `DirectSessionReader`, the REAL Session Browser read owner
 * and the shipped SDK over a scripted pane. The Welcome's Resume action is a
 * pointer event on the wire; everything after it is production code.
 *
 * PRODUCTION PREREQUISITES REPRODUCED
 * - real Host services + live Agents, the real runner, `SubmissionController`,
 *   Direct `SessionWriter`/`SessionReader`, command registration, the real TSP
 *   renderer and its native Session Browser
 * - the official turn-boundary projection behind `SessionReader.blank`
 * - the official persistence seam behind the pre-boot blank Sessions
 * TEST STAND-INS / SUBSTITUTIONS
 * - the scripted streaming LLM adapter (the model endpoint only)
 * - the scripted tty pane (its advertised kinds ARE the handshake)
 * - prototype recorders on `DirectSessionReader.list`/`.blank` (read-only
 *   observers: the UNBOUND original is saved and re-called verbatim)
 * DELIBERATELY ABSENT
 * - a user profile and external providers; a physical Tern GUI / OS input path
 *   (this lane is `CONTROL_INJECTED_WIRE`, never `OS_INPUT_VERIFIED`)
 * @module @xmoon76/dsh-pi-tui/test/runtime/direct/tern-tsp-welcome-commands
 */
import assert from 'node:assert/strict'
import { test } from 'vitest'
import { DirectSessionReader } from '../../../src/runtime/direct/session-direct.ts'
import { createDirectTspFixture, waitFor, waitForInputDelivery, type DirectTspFixture } from '../../support/direct-tsp-fixture.ts'
import { clickNode, pickerNode, pickerProps, wireNodes, type WireNode } from '../../support/tsp-picker-wire.ts'
import { sendActivate, sendPickerAction, sendSelect } from '../../support/tsp-picker-wire.ts'

const BROWSER = 'session-browser-'
const WELCOME = 'welcome-'

function welcomeNodes(fixture: DirectTspFixture): WireNode[] {
  return wireNodes(fixture.pane).filter(node => node.id.includes(WELCOME))
}

/** Whether Main currently shows the D Welcome. */
function welcomeShown(fixture: DirectTspFixture): boolean {
  return welcomeNodes(fixture).some(node => node.id.includes('welcome-box'))
}

/** The Resume node, if the Welcome paints one. */
function resumeNode(fixture: DirectTspFixture): WireNode | undefined {
  return welcomeNodes(fixture).find(node => node.id.includes('welcome-resume') && node.p.tag === 'button')
}

/** Every text the Dock carries right now (it must never hold a welcome line). */
function dockTexts(fixture: DirectTspFixture): string[] {
  return wireNodes(fixture.pane)
    .filter(node => node.id.startsWith('dock.'))
    .map(node => (typeof node.p.text === 'string' ? node.p.text : ''))
    .filter(text => text !== '')
}

/** Wait for the pane's composer to hold exactly this text. */
async function composerHolds(fixture: DirectTspFixture, text: string): Promise<void> {
  await waitFor(`the composer holds ${JSON.stringify(text)}`, () => {
    const editor = wireNodes(fixture.pane).find(node => node.k === 'editor')
    return editor !== undefined && editor.p.text === text
  })
}

/** Type one line into the composer and submit it (the production input ladder). */
async function submitInput(fixture: DirectTspFixture, command: string): Promise<void> {
  fixture.pane.input.type(command)
  await composerHolds(fixture, command)
  fixture.pane.input.type('\r')
  // The submit is admitted only once the frame that shows the line has been
  // painted, so the Enter rides the same ladder a real user's key does.
  await waitFor('the submitted line left the composer', () => {
    const editor = wireNodes(fixture.pane).find(node => node.k === 'editor')
    return editor === undefined || editor.p.text !== command
  }, 20_000)
}

/**
 * Read-only recorders over the PRODUCTION Direct reader. The patch is installed
 * BEFORE any fixture boots (a repaint during startup is evidence too) and
 * follows the repo's producer-fact rules: the UNBOUND prototype originals are
 * saved, every call goes through `original.call(this, …)`, the recorder returns
 * the ORIGINAL outcome unchanged, and the reader instance is recorded rather
 * than filtered (a Cordis `ctx.get` answer is a proxy, so `===` on it proves
 * nothing).
 */
function recordReaderCalls(): {
  readonly listStarts: Array<string | undefined>
  readonly lists: Array<{ readonly reader: DirectSessionReader; readonly currentSessionId: string | undefined; readonly rows: readonly string[] }>
  readonly blanks: Array<{ readonly reader: DirectSessionReader; readonly sessionId: string; readonly outcome: boolean | undefined }>
  detach(): void
} {
  const listStarts: Array<string | undefined> = []
  const lists: Array<{ reader: DirectSessionReader; currentSessionId: string | undefined; rows: readonly string[] }> = []
  const blanks: Array<{ reader: DirectSessionReader; sessionId: string; outcome: boolean | undefined }> = []
  const originalList = DirectSessionReader.prototype.list
  const originalBlank = DirectSessionReader.prototype.blank
  DirectSessionReader.prototype.list = async function (currentSessionId, signal) {
    listStarts.push(currentSessionId)
    const rows = await originalList.call(this, currentSessionId, signal)
    lists.push({ reader: this, currentSessionId, rows: (rows ?? []).map(row => row.id) })
    return rows
  }
  DirectSessionReader.prototype.blank = function (sessionId) {
    const outcome = originalBlank.call(this, sessionId)
    blanks.push({ reader: this, sessionId, outcome })
    return outcome
  }
  return {
    lists,
    listStarts,
    blanks,
    detach(): void {
      DirectSessionReader.prototype.list = originalList
      DirectSessionReader.prototype.blank = originalBlank
    },
  }
}

/** The controlled editor's current text on the wire. */
function editorText(fixture: DirectTspFixture): string {
  const editor = wireNodes(fixture.pane).find(node => node.k === 'editor')
  return typeof editor?.p.text === 'string' ? editor.p.text : ''
}

/** The controlled editor's caret offset (UTF-16 units, as the SDK counts them). */
function editorCaret(fixture: DirectTspFixture): number | undefined {
  const editor = wireNodes(fixture.pane).find(node => node.k === 'editor')
  return typeof editor?.p.cursor === 'number' ? editor.p.cursor : undefined
}

/** Every focus target the SDK actually sent, in order. */
function focusOps(fixture: DirectTspFixture): string[] {
  const out: string[] = []
  for (const frame of fixture.pane.frames())
    for (const op of frame.ops) if (op[0] === 'focus') out.push(String(op[1]))
  return out
}

test('a resumed blank session presents Welcome from the real turn-boundary authority', async (t) => {
  const { testLifecycle } = await import('../../support/temp-lifecycle.ts')
  const life = testLifecycle({ after: t.onTestFinished })
  const workRoot = life.tempDir('dsh-welcome-blank-')
  const reads = recordReaderCalls()
  life.defer(() => reads.detach())
  const fixture = await createDirectTspFixture(life, {
    workRoot,
    sessionBrowser: true,
    composerActions: true,
    persistedBlankSession: { id: 'welcome-blank-session' },
    startup: { sessionId: 'welcome-blank-session' },
  })
  try {
    await waitForInputDelivery(fixture.pane)
    await waitFor('the blank main subject presents the Welcome', () => welcomeShown(fixture), 25_000)
    const ids = welcomeNodes(fixture).map(node => node.id)
    assert.ok(ids.some(id => id.includes('welcome-name')), 'the product name line is painted')
    assert.ok(ids.some(id => id.endsWith('welcome-version')), 'the committed version line is painted')
    assert.ok(ids.some(id => id.includes('welcome-resume')), 'the single Resume action is painted')
    assert.equal(dockTexts(fixture).filter(text => text.includes('DSH session')).length, 0,
      'the retired Dock welcome line is gone from the wire')
    assert.equal(JSON.stringify(welcomeNodes(fixture)).includes('welcome-blank-session'), false,
      'the Welcome states no Session id, never even indirectly')
    // The authority this presentation came from is the official semantic read.
    const blankReads = reads.blanks.filter(read => read.sessionId === 'welcome-blank-session')
    assert.ok(blankReads.some(read => read.outcome === true),
      'SessionReader.blank() answered true for the resumed blank Session')
    assert.ok(blankReads.every(read => read.reader !== undefined),
      'every read came through the production Direct reader instance')
  } finally {
    // reason: the fixture's OWN teardown drain (it releases the pane/fibers); not a wait for a fact
    await fixture.settle()
  }
})

test('the first real turn retires Welcome and its Resume entry opens the persisted session on the next mount', async (t) => {
  const { testLifecycle } = await import('../../support/temp-lifecycle.ts')
  const life = testLifecycle({ after: t.onTestFinished })
  const workRoot = life.tempDir('dsh-welcome-turn-')
  const reads = recordReaderCalls()
  life.defer(() => reads.detach())
  const seed = await createDirectTspFixture(life, {
    workRoot,
    sessionBrowser: true,
    composerActions: true,
    deltas: ['first answer'],
  })
  let sessionEvents: (() => readonly { readonly type: string }[]) | undefined
  const prompts = seed.recordPrompts(record => { sessionEvents = record.sessionEvents })
  life.defer(() => prompts.detach())
  const sessions = seed.ctx.get('sessions') as unknown as { flush(session: unknown): Promise<boolean> }
  const originalFlush = sessions.flush
  let turnFlushed = false
  sessions.flush = async function (this: typeof sessions, session: unknown): Promise<boolean> {
    const result = await originalFlush.call(this, session)
    turnFlushed = result
    return result
  }
  try {
    await waitForInputDelivery(seed.pane)
    // The sessionless boot: the application's own formal idle commit is the
    // ONLY source of this invitation, so it must be on the wire before any
    // Session exists — and with no subject, no blank read is allowed.
    await waitFor('the sessionless Welcome to own Main', () => welcomeShown(seed), 25_000)
    assert.equal(reads.blanks.length, 0, 'a sessionless surface performs no blank read')
    await submitInput(seed, 'start the first turn')
    await waitFor('the first real model request to run', () => seed.modelCalls() === 1, 25_000)
    await waitFor('the first projected row to reach the wire', () => {
      const wire = wireNodes(seed.pane).map(node => node.id).join(' ')
      return /main\.s\d+-msg-/u.test(wire)
    })
    assert.equal(prompts.calls(), 1, 'exactly one real prompt was written')
    await waitFor('the started turn to take the invitation away', () => !welcomeShown(seed), 25_000)
    assert.ok(reads.blanks.length > 0, 'the repaint consulted the official blank authority')
    assert.ok(reads.blanks.every(read => read.outcome !== undefined),
      'the Direct turn-boundary projection answers with a real bit, never unknown')
    assert.ok(reads.blanks.some(read => read.outcome === false),
      'the live Session is authoritatively NOT blank once its turn ran')
    await waitFor('the first turn completed', () =>
      sessionEvents?.().some(event => event.type === 'turn/end') === true, 25_000)
    await waitFor('the completed turn has been persisted', () => turnFlushed, 25_000)
  } finally {
    sessions.flush = originalFlush
    // reason: the fixture's OWN teardown drain (it releases the pane/fibers); not a wait for a fact
    await seed.settle()
  }
  const target = reads.blanks.find(read => read.outcome === false)?.sessionId
  assert.ok(target, 'the first turn published an authoritative nonblank session')
  const fixture = await createDirectTspFixture(life, { workRoot, sessionBrowser: true, composerActions: true })
  const agents = fixture.ctx.get('agents') as unknown as { resume(options: unknown): Promise<unknown> }
  const originalResume = agents.resume
  const opened: string[] = []
  agents.resume = async function (this: typeof agents, options: unknown): Promise<unknown> {
    opened.push(String((options as { resumeSessionId?: unknown }).resumeSessionId))
    return originalResume.call(this, options)
  }
  life.defer(() => { agents.resume = originalResume })
  try {
    await waitForInputDelivery(fixture.pane)
    await waitFor('the sessionless Welcome to own Main', () => welcomeShown(fixture), 25_000)
    const before = reads.listStarts.length
    const button = resumeNode(fixture)
    assert.ok(button?.p.actions, 'the registered Resume action is operable')
    clickNode(fixture.pane, button!)
    await waitFor('the Browser is ready', () => pickerProps(fixture.pane, BROWSER).state === 'ready', 25_000)
    assert.equal(reads.listStarts.length, before + 1, 'one action starts exactly one authoritative list')
    assert.ok(reads.lists.at(-1)?.rows.includes(target), 'the official list includes the persisted target')
    const picker = pickerNode(fixture.pane, BROWSER)!.id
    const item = 'session:' + target
    const items = () => (pickerProps(fixture.pane, BROWSER).items ?? []) as Array<Record<string, unknown>>
    if (!items().some(row => row.id === item)) {
      const folder = items().find(row => String(row.id).startsWith('workspace:'))
      assert.ok(folder, 'the target is listed under an actual Workspace or the Unassigned folder')
      sendActivate(fixture.pane, String(folder.id), picker)
    }
    await waitFor('the nonblank target is visible', () => items().some(row => row.id === item), 25_000)
    sendSelect(fixture.pane, item, picker)
    await waitFor('the target is selected', () => pickerProps(fixture.pane, BROWSER).selected === item)
    sendActivate(fixture.pane, item, picker)
    await waitFor('the persisted nonblank subject replaces the Welcome', () =>
      !welcomeShown(fixture) && pickerNode(fixture.pane, BROWSER) === undefined &&
      wireNodes(fixture.pane).some(node => String(node.p.text ?? '').includes('start the first turn')), 25_000)
    const after = reads.listStarts.length
    clickNode(fixture.pane, button!)
    fixture.pane.key('x')
    await composerHolds(fixture, 'x')
    assert.equal(pickerNode(fixture.pane, BROWSER), undefined)
    assert.equal(reads.listStarts.length, after, 'the retired CTA cannot list for the new subject')
    assert.deepEqual(opened, [target], 'one activation opens exactly the selected Direct session')
  } finally {
    // reason: fixture-owned teardown drain releases the pane and fibers; not a fact observation.
    await fixture.settle()
  }
})

test('a Host-owned /sessions leaves a disabled Welcome action and starts no listing', async (t) => {
  const { testLifecycle } = await import('../../support/temp-lifecycle.ts')
  const life = testLifecycle({ after: t.onTestFinished })
  const workRoot = life.tempDir('dsh-welcome-hostname-')
  const hostInvocations: string[] = []
  const reads = recordReaderCalls()
  life.defer(() => reads.detach())
  const fixture = await createDirectTspFixture(life, {
    workRoot,
    sessionBrowser: true,
    composerActions: true,
    hostCommands: [{
      name: 'sessions',
      description: 'Host-owned sessions command',
      handler: (invocation) => { hostInvocations.push(invocation.rawInput) },
    }],
  })
  try {
    await waitForInputDelivery(fixture.pane)
    await waitFor('the sessionless Welcome to own Main', () => welcomeShown(fixture), 25_000)
    const button = resumeNode(fixture)
    assert.ok(button !== undefined, 'the action is still stated')
    assert.equal(button?.p.actions, undefined,
      'a degraded registration paints no operable affordance at all')
    const attrs = button?.p.attrs as Record<string, unknown> | undefined
    assert.equal(attrs?.['aria-disabled'], 'true', 'and it says so accessibly')
    assert.equal(attrs?.disabled, 'disabled', 'with the real disabled attribute')
    clickNode(fixture.pane, button!)
    fixture.pane.key('x')
    await composerHolds(fixture, 'x')
    assert.equal(pickerNode(fixture.pane, BROWSER), undefined, 'nothing opened')
    assert.equal(reads.listStarts.length, 0, 'and no Session listing was read')
    assert.equal(hostInvocations.length, 0, 'the Host-owned command was not invoked either')
  } finally {
    // reason: the fixture's OWN teardown drain (it releases the pane/fibers); not a wait for a fact
    await fixture.settle()
  }
})

test('cancelling the Welcome Browser leaves the draft, the caret and the Editor focus exactly as they were', async (t) => {
  const { testLifecycle } = await import('../../support/temp-lifecycle.ts')
  const life = testLifecycle({ after: t.onTestFinished })
  const workRoot = life.tempDir('dsh-welcome-cancel-')
  const reads = recordReaderCalls()
  life.defer(() => reads.detach())
  const fixture = await createDirectTspFixture(life, {
    workRoot,
    sessionBrowser: true,
    composerActions: true,
    persistedBlankSessions: [{ id: 'welcome-cancel-target' }, { id: 'welcome-next-target' }],
    startup: { sessionId: 'welcome-cancel-target' },
  })
  try {
    await waitForInputDelivery(fixture.pane)
    await waitFor('the blank subject presents the Welcome', () => welcomeShown(fixture), 25_000)
    // A multi-line draft with a non-BMP cluster, typed through the REAL input
    // loop (Shift+Enter is the editor's own newline, never a submit).
    for (const char of '第一行 🙂') fixture.pane.key(char)
    fixture.pane.key('\u001b[13;2u')
    for (const char of 'tail') fixture.pane.key(char)
    const expected = '第一行 🙂\ntail'
    await waitFor('the draft reaches the composer', () => editorText(fixture) === expected, 20_000)
    const caretBefore = editorCaret(fixture)
    const focusBefore = focusOps(fixture).length
    const button = resumeNode(fixture)
    assert.ok(button !== undefined, 'the Welcome action is painted')
    clickNode(fixture.pane, button!)
    await waitFor('the Browser opens', () => pickerNode(fixture.pane, BROWSER) !== undefined, 25_000)
    sendPickerAction(fixture.pane, 'close', BROWSER)
    await waitFor('the Browser closes', () => pickerNode(fixture.pane, BROWSER) === undefined, 20_000)
    assert.equal(editorText(fixture), expected, 'the draft is exactly what the user typed')
    assert.equal(editorCaret(fixture), caretBefore, 'the caret did not move')
    assert.ok(focusOps(fixture).length > focusBefore, 'the Editor took the focus back')
    assert.equal(focusOps(fixture).at(-1), 'dock.quiet-composer.composer',
      'the restored focus is the ONE composer, not a Welcome node')
    assert.ok(welcomeShown(fixture), 'the blank subject presents its Welcome again')
    const stale = resumeNode(fixture)!
    const oldScope = String(stale.p.key)
    // A quiet blank is deliberately hidden from Browse; explicit typed resume
    // still uses the authoritative complete roster.
    for (const _ of expected) fixture.pane.key('\x7f')
    await composerHolds(fixture, '')
    await submitInput(fixture, '/resume welcome-next-target')
    await waitFor('the incoming blank subject has its own CTA', () => {
      const now = resumeNode(fixture)?.p.key
      return typeof now === 'string' && now !== oldScope
    }, 25_000)
    assert.ok(reads.blanks.some(read => read.sessionId === 'welcome-next-target' && read.outcome === true))
    const after = reads.listStarts.length
    clickNode(fixture.pane, stale)
    fixture.pane.key('x')
    await composerHolds(fixture, 'x')
    assert.equal(pickerNode(fixture.pane, BROWSER), undefined)
    assert.equal(reads.listStarts.length, after, 'the old blank CTA cannot list for the incoming subject')
  } finally {
    // reason: the fixture's OWN teardown drain (it releases the pane/fibers); not a wait for a fact
    await fixture.settle()
  }
})
