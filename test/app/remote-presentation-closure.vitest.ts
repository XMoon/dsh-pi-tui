import assert from 'node:assert/strict'
import { createAppLifecycleGuard } from '../support/app-lifecycle-guard.ts'
import { afterEach, test } from 'vitest'
import { TuiApp } from '../../src/tui-app.ts'
import { VirtualTerminal } from '../support/virtual-terminal.ts'
import { RemotePendingInputReader } from '../../src/runtime/remote/pending-input-reader-remote.ts'
import { RemoteSubmissionPresentation } from '../../src/app/remote/submission-presentation.ts'
import type { RemotePendingSubmission } from '../../src/app/remote/submission-presentation.ts'
import type { RemoteConnectionGenerationSource } from '../../src/runtime/remote/session-reader-remote.ts'
import { createObservableGenerationHarness } from '../support/remote-generation.ts'
import { buildPendingPresentation } from '../../src/app/surface/pending-presentation.ts'

const { started: startedApps, disposeAll: disposeStartedApps } = createAppLifecycleGuard<TuiApp>()
afterEach(() => {
  disposeStartedApps()
})

function startApp(): { vt: VirtualTerminal; app: TuiApp } {
  const vt = new VirtualTerminal(100, 48)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} })
  app.start()
  startedApps.add(app)
  return { vt, app }
}

/** One official durable inbox message shape (id + content + source). */
interface OfficialInboxMessage {
  readonly id: string
  readonly content: readonly unknown[]
  readonly source: { readonly kind?: string; readonly rpcId?: string }
}

/** The official alpha2 durable inbox projection value. */
interface OfficialInbox {
  readonly 'next-turn': readonly OfficialInboxMessage[]
  readonly 'next-step': readonly OfficialInboxMessage[]
}

const EMPTY_INBOX: OfficialInbox = { 'next-turn': [], 'next-step': [] }

/** The official Session read facts both D2.2 Remote adapters consume. */
interface OfficialSnapshot {
  readonly inbox: OfficialInbox
  readonly running: boolean
  readonly pendingSubmissions: readonly RemotePendingSubmission[]
}

interface OfficialSessionFace {
  getSnapshot(): { readonly running: boolean; readonly pendingSubmissions: readonly RemotePendingSubmission[] }
  readonly projections: {
    faceOf(key: string): { getSnapshot(): unknown }
  }
}

/** The ClientSessions face that structurally satisfies BOTH adapters. */
interface BothSessionsSource {
  binding(sessionId: string): { readonly session: OfficialSessionFace } | undefined
}

function officialSession(initial: OfficialSnapshot): {
  readonly sessions: BothSessionsSource
  set(next: Partial<OfficialSnapshot>): void
} {
  let state = initial
  const face: OfficialSessionFace = {
    getSnapshot: () => ({ running: state.running, pendingSubmissions: state.pendingSubmissions }),
    projections: {
      faceOf: key => ({ getSnapshot: () => key === 'inbox' ? state.inbox : undefined }),
    },
  }
  return {
    sessions: { binding: id => id === 'session-a' ? { session: face } : undefined },
    set(next) { state = { ...state, ...next } },
  }
}

const textOf = (content: readonly unknown[]): string => content
  .map(block => {
    if (typeof block !== 'object' || block === null) return ''
    const value = block as { readonly type?: unknown; readonly text?: unknown }
    return value.type === 'text' && typeof value.text === 'string' ? value.text : ''
  })
  .join(' ')

function presentOnce(
  app: TuiApp,
  sessions: BothSessionsSource,
  generation: RemoteConnectionGenerationSource,
  sessionId = 'session-a',
): void {
  const reader = new RemotePendingInputReader(sessions, generation)
  const echoes = new RemoteSubmissionPresentation(sessions, generation)
  const rows = buildPendingPresentation({ hasDurableUserRpcId: () => false,
    pending: reader.snapshot(sessionId),
    submissions: echoes.snapshot(sessionId) ?? [],
    textOf,
  })
  app.setPendingInputPresentation(rows)
}

test('Remote accepted echoes paint each placement, and only matching Host identity retires the local duplicate', async () => {
  const { vt, app } = startApp()
  const generation = createObservableGenerationHarness()
  const host = officialSession({
    inbox: EMPTY_INBOX,
    running: true,
    pendingSubmissions: [
      { requestId: 'req-1', placement: 'queued', time: 1, text: 'QUEUE-SAME', attachments: [] },
      { requestId: 'req-2', placement: 'queued', time: 2, text: 'QUEUE-SAME', attachments: [] },
      { requestId: 'req-3', placement: 'queued', time: 3, text: '', attachments: [{ type: 'image', value: { previewUrl: 'blob:x', name: 'shot.png' } }] },
      { requestId: 'req-4', placement: 'steering', time: 4, text: '', attachments: [{ type: 'image', value: { previewUrl: 'blob:y', name: 'diagram.png' } }] },
    ],
  })
  const paint = async () => {
    presentOnce(app, host.sessions, generation.source)
    await vt.waitForRender()
    return vt.getViewport().join('\n')
  }
  let view = await paint()
  assert.equal((view.match(/QUEUE-SAME/g) ?? []).length, 2, view)
  assert.match(view, /QUEUE-SAME[^\n]*sending…/u)
  assert.match(view, /\[Image: shot\.png\][^\n]*sending…/u)
  assert.ok(view.includes('[Image: diagram.png]') && view.includes('steering…'), view)
  host.set({ inbox: { 'next-turn': [{ id: 'occ-1', content: [{ type: 'text', text: 'QUEUE-SAME' }], source: { kind: 'user', rpcId: 'req-1' } }], 'next-step': [] } })
  view = await paint()
  assert.equal((view.match(/QUEUE-SAME/g) ?? []).length, 2, view)
  const sameRows = view.split('\n').filter(row => row.includes('QUEUE-SAME'))
  assert.equal(sameRows.filter(row => row.includes('sending…')).length, 1, view)

  host.set({
    inbox: EMPTY_INBOX, running: false,
    pendingSubmissions: [{ requestId: 'idle', placement: 'transcript', time: 5, text: 'IDLE-LOCAL', attachments: [] }],
  })
  view = await paint()
  assert.ok(view.includes('❯ IDLE-LOCAL') && view.includes('sending…'), view)
  assert.doesNotMatch(view, /to steer all|to recall all|QUEUE-SAME/u)
})

test('Remote authoritative Context and user occurrences preserve the rendered order without text correlation', async () => {
  const { vt, app } = startApp()
  const generation = createObservableGenerationHarness()
  const message = (id: string, text: string, kind: string) => ({ id, content: [{ type: 'text', text }], source: { kind } })
  const host = officialSession({
    inbox: { 'next-turn': [], 'next-step': [
      message('a', 'CONTEXT-A', 'tool-jobs'),
      message('b', 'USER-B', 'user'),
      message('c', 'CONTEXT-C', 'subagent-settled'),
    ] },
    running: true,
    pendingSubmissions: [{ requestId: 'human', placement: 'steering', time: 1, text: 'CONTEXT-C', attachments: [] }],
  })
  presentOnce(app, host.sessions, generation.source)
  await vt.waitForRender()
  const view = vt.getViewport().join('\n')
  const a = view.indexOf('CONTEXT-A')
  const b = view.indexOf('USER-B')
  const c = view.indexOf('CONTEXT-C')
  assert.ok(a >= 0 && b > a && c > b, view)
  assert.equal((view.match(/CONTEXT-C/g) ?? []).length, 2, view)
  assert.ok(view.includes('❯ USER-B') && view.includes('❯ CONTEXT-C'), view)
  assert.ok(!view.includes('❯ CONTEXT-A'), view)
  assert.ok(view.includes('waiting for next step…') && view.includes('steering…'), view)
  assert.doesNotMatch(view, /to steer all|to recall all/u)
})

test('Remote rendered pending state retires on unavailable binding or subject switch, and durable rebind restores only current facts', async () => {
  const { vt, app } = startApp()
  const generation = createObservableGenerationHarness()
  const host = officialSession({
    inbox: { 'next-turn': [], 'next-step': [{ id: 'ctx', content: [{ type: 'text', text: 'CURRENT-CONTEXT' }], source: { kind: 'tool-jobs' } }] },
    running: true,
    pendingSubmissions: [
      { requestId: 'q', placement: 'queued', time: 1, text: 'CURRENT-QUEUE', attachments: [] },
      { requestId: 's', placement: 'steering', time: 2, text: 'CURRENT-STEER', attachments: [] },
    ],
  })
  let bindable = true
  const sessions: BothSessionsSource = { binding: id => bindable ? host.sessions.binding(id) : undefined }
  const paint = async (id = 'session-a') => {
    presentOnce(app, sessions, generation.source, id)
    await vt.waitForRender()
    return vt.getViewport().join('\n')
  }
  const current = /CURRENT-(?:CONTEXT|QUEUE|STEER)/u
  const before = await paint()
  for (const text of ['CURRENT-CONTEXT', 'CURRENT-QUEUE', 'CURRENT-STEER']) assert.ok(before.includes(text), before)
  bindable = false
  assert.doesNotMatch(await paint(), current)
  bindable = true
  host.set({ pendingSubmissions: [] })
  assert.ok((await paint()).includes('CURRENT-CONTEXT'))
  generation.set({ id: 2 })
  bindable = false
  assert.doesNotMatch(await paint(), current)
  bindable = true
  const rebound = await paint()
  assert.ok(rebound.includes('CURRENT-CONTEXT'), rebound)
  assert.doesNotMatch(rebound, /CURRENT-(?:QUEUE|STEER)/u)
  assert.doesNotMatch(await paint('session-b'), current)
})
