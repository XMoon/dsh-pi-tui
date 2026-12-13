/** Renderer-neutral port boundaries and actual forwarding/failure semantics. */

import assert from 'node:assert/strict'
import { test } from 'vitest'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import type { SubmissionComposerPort } from '../../src/app/submission/composer-port.ts'
import { pituiSurfaceInteractionPresenter, type PiTuiInteractionApp } from '../../src/app/surface/interaction-presenter.ts'
import { createUserShell } from '../../src/app/submission/user-shell.ts'
import type { InterruptAgentLike } from '../../src/app/session/interrupt.ts'
import { createSurfaceDraftImageProjection } from '../../src/app/surface/runtime.ts'

const CONTROLLER_SOURCE = fileURLToPath(new URL('../../src/app/submission/controller.ts', import.meta.url))
const USER_SHELL_SOURCE = fileURLToPath(new URL('../../src/app/submission/user-shell.ts', import.meta.url))

// ── Static: the submission owner reads the port, not TuiApp ─────────────────

test('the submission controller imports no TuiApp binding', () => {
  const source = readFileSync(CONTROLLER_SOURCE, 'utf8')
  // Type-only compatibility re-exports are fine; a VALUE/TYPE binding of the
  // class itself would let PiTui-only members creep back in.
  assert.equal(
    /import\s+(type\s+)?\{[^}]*\bTuiApp\b[^}]*\}\s*from\s*'[^']*tui-app\.ts'/.test(source), false,
    'controller.ts must not import TuiApp (the SubmissionComposerPort is the only composer seam)',
  )
})

test('the user shell keeps only the local-card TuiApp members', () => {
  const source = readFileSync(USER_SHELL_SOURCE, 'utf8')
  // The interrupt/failure notices must route through the injected
  // renderer-neutral `notify`, never `deps.app().notify`.
  const appNotifyUses = [...source.matchAll(/deps\.app\(\)\.notify/g)]
  assert.equal(appNotifyUses.length, 0,
    'UserShell failure/interrupt notices must use the injected notify, not deps.app().notify')
  // The remaining app uses are the local-card lifecycle only.
  for (const match of [...source.matchAll(/deps\.app\(\)\.(\w+)/g)]) {
    assert.ok(
      ['pushLocalMessage', 'updateLocalMessage', 'removeLocalMessage', 'captureLocalShellPlacement', 'setLocalShellSubmissionState'].includes(match[1]!),
      `unexpected UserShell app member use: ${match[1]}`,
    )
  }
})

test('the PiTui presenter forwards every member to the app receiver and forwards presentation withdrawal', async () => {
  const calls: string[] = []
  const app: PiTuiInteractionApp = {
    // `this` identity is the receiver witness: a spread copy (`{ ...app }`)
    // would call these functions with the ADAPTER as receiver.
    showApprovalPrompt(request, agentInputWait = false) {
      assert.equal(this, app, 'the presenter must call the app as receiver')
      calls.push(`approval:${request.toolName}:${agentInputWait}`)
      return Promise.resolve('allowed-once')
    },
    askQuestions(questions, signal, status, agentInputWait = false) {
      assert.equal(this, app, 'the presenter must call the app as receiver')
      calls.push(`ask:${questions.length}:${signal === undefined}:${status === undefined}:${agentInputWait}`)
      return Promise.resolve([])
    },
    setSettledQuestionAnswersLookup(lookup) {
      assert.equal(this, app, 'the presenter must call the app as receiver')
      calls.push(`lookup:${lookup === undefined ? 'clear' : 'set'}`)
    },
    notify(text, kind = 'info') {
      assert.equal(this, app, 'the presenter must call the app as receiver')
      calls.push(`notify:${text}:${kind}`)
    },
    setQuestionAttention(count) {
      assert.equal(this, app, 'the presenter must call the app as receiver')
      calls.push(`attention:${count}`)
    },
    withdrawPresentations(lifetimes) {
      assert.equal(this, app, 'the presenter must call the app as receiver')
      calls.push(`withdraw:${lifetimes.length}`)
    },
  }
  const presenter = pituiSurfaceInteractionPresenter(app)
  const outcome = await presenter.showApprovalPrompt({ toolName: 'bash', reason: 'why' }, true)
  assert.equal(outcome, 'allowed-once')
  assert.deepEqual(await presenter.askQuestions([], undefined, undefined, false), [])
  presenter.setSettledQuestionAnswersLookup(undefined)
  presenter.notify('a notice', 'error')
  presenter.setQuestionAttention(3)
  // A split-Client presentation withdrawal forwards to the mounted app's OWN
  // seat owner; the adapter invents nothing.
  const lifetime = new AbortController().signal
  presenter.withdrawPresentations([lifetime])
  // The PiTui teardown cancellation owner is the app's own disposal: the
  // adapter must NOT invent a second pending withdrawal path on this branch.
  presenter.withdrawPending()
  assert.deepEqual(calls, [
    'approval:bash:true',
    'ask:0:true:true:false',
    'lookup:clear',
    'notify:a notice:error',
    'attention:3',
    'withdraw:1',
  ])
})

// ── Behavioral: the UserShell interrupt notice is renderer-neutral ──────────

test('the UserShell interrupt error notice routes through the injected renderer-neutral notify', async () => {
  const notices: string[] = []
  const cardCalls: string[] = []
  // A minimal local-card app double: only the members the run()/card path
  // uses; the interrupt path must never touch them.
  const appDouble = {
    captureLocalShellPlacement: () => ({ anchor: undefined, turn: undefined, target: 'beginning' as const, acceptedOrder: 0 }),
    pushLocalMessage: (card: unknown) => { cardCalls.push('push'); return card },
    updateLocalMessage: (card: unknown) => { cardCalls.push('update'); return card },
    removeLocalMessage: () => { cardCalls.push('remove') },
  }
  // A control interrupt whose backend cancel REJECTS, so the interrupt path
  // reaches its onError notice.
  const failingWriter = {
    cancel: () => Promise.reject(new Error('cancel port refused')),
    prompt: () => Promise.resolve(),
    updateQueue: () => Promise.resolve(),
  }
  // The real observable neutral notify resolves the wait; Vitest owns the
  // failure timeout, so no competing timer remains after the test.
  let notifyArrived!: (message: string) => void
  const notified = new Promise<string>(resolve => { notifyArrived = resolve })
  const shell = createUserShell<InterruptAgentLike>({
    app: () => appDouble as never,
    notify: (message, kind) => { assert.equal(kind, 'error'); notices.push(message); notifyArrived(message) },
    diag: { debug() {}, info() {}, warn() {}, error() {}, dispose() {} },
    isCleanedUp: () => false,
    liveAgent: () => undefined,
    ownership: { generation: () => 1 },
    // The interrupt control admission: the injected backend cancel REJECTS,
    // which is the failure this test observes on the neutral notify.
    session: {
      withWriter: ((_scope: unknown, task: () => unknown) => Promise.resolve().then(task)) as never,
      interrupt: () => Promise.reject(new Error('cancel port refused')),
    },
    requireLiveScope: () => { throw new Error('not exercised') },
    captureLiveScope: () => ({ sessionId: 'session-b0' }) as never,
    isLiveScopeCurrent: () => true,
    writerSection: (_scope, task) => task(),
    writer: failingWriter as never,
    status: { sessionCwd: () => '/tmp' },
    tuiSettings: undefined,
    shell: { execute: () => Promise.resolve({ kind: 'unavailable', reason: new Error('not exercised') }) } as never,
    submission: { settleAck: () => {}, markDispatch: () => {} },
  })
  shell.interrupt()
  // The failed cancel surfaces through the NEUTRAL notify; the card members
  // were never touched by the interrupt path.
  const firstNotice = await notified
  assert.ok(firstNotice.includes('cancel port refused'),
    `the interrupt failure surfaced through the neutral notify: ${JSON.stringify(notices)}`)
  assert.deepEqual(cardCalls, [], 'the interrupt path never touches the PiTui local-card surface')
  shell.dispose()
})

// ── PR4: the draft projection is READ-ONLY and LIVE ─────────────────────────

test('the draft projection exposes no mutation member and reads the LIVE composer text', () => {
  let draft = ''
  const staged = [stagedDraft('a.png'), stagedDraft('b.png')]
  const projection = createSurfaceDraftImageProjection(
    () => ({ getDraft: () => draft } as unknown as SubmissionComposerPort),
    { values: () => staged },
  )

  // The renderer never receives a writer: `occurrences()` is the whole surface.
  assert.deepEqual(Object.keys(projection), ['occurrences'])

  assert.deepEqual(projection.occurrences(), [], 'an empty draft references nothing')
  draft = `${staged[0]!.placeholder} and ${staged[1]!.placeholder}`
  assert.deepEqual(projection.occurrences().map(occurrence => occurrence.image.id), [1, 2],
    'the projection re-reads the live text on every call')
  draft = staged[1]!.placeholder
  assert.deepEqual(projection.occurrences().map(occurrence => occurrence.image.id), [2],
    'deleting a token retires that occurrence on the NEXT call — no cache, no list')
})

test('the draft projection answers [] before the mount or without a preview source', () => {
  const seat = { getDraft: () => '[image #1 (640×360)]' } as unknown as SubmissionComposerPort

  assert.deepEqual(createSurfaceDraftImageProjection(() => undefined, { values: () => [] }).occurrences(), [],
    'no live composer yet answers [] — never a fabricated occurrence')
  assert.deepEqual(createSurfaceDraftImageProjection(() => seat, undefined).occurrences(), [],
    'no preview source answers [] rather than inventing a store')
})

/** One staged draft of the given name and a canonical placeholder. */
function stagedDraft(name: string): import('../../src/client/media/image/types.ts').DraftImage {
  const id = name === 'a.png' ? 1 : 2
  return {
    id,
    kind: 'image',
    source: { type: 'clipboard' },
    bytes: new Uint8Array(4),
    mediaType: 'image/png',
    width: 640,
    height: 360,
    byteLength: 4,
    name,
    placeholder: `[image #${id} (640×360)]`,
  }
}
