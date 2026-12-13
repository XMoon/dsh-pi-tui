/**
 * Search / disclosure ownership across surface transitions
 * and topology mutation. The reveal resolution and the dismissal promotion
 * read the SAME owner (`searchRevealOwnerFor`), a FLAT regular cluster never
 * mints an inoperable owner, and a structural rebuild re-resolves the current
 * container instead of a stale synthetic identity.
 * @module @xmoon76/dsh-pi-tui/compact-search-hardening.vitest
 */

import assert from 'node:assert/strict'
import { createAppLifecycleGuard } from '../support/app-lifecycle-guard.ts'
import { afterEach, test } from 'vitest'
import type { TranscriptMessage } from '../../src/transcript.ts'
import { transcriptTurnOf } from '../../src/domain/transcript/semantics.ts'
import { TuiApp } from '../../src/tui-app.ts'
import type { DisplayState } from '../../src/domain/display/preset.ts'
import { VirtualTerminal } from '../support/virtual-terminal.ts'

const { started: startedApps, disposeAll: disposeStartedApps } = createAppLifecycleGuard<TuiApp>()
afterEach(() => {
  disposeStartedApps()
})

function startApp(preset: DisplayState['preset'] = 'compact'): { vt: VirtualTerminal; app: TuiApp } {
  const vt = new VirtualTerminal(100, 30)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} }, { displayState: { preset } })
  app.start()
  startedApps.add(app)
  return { vt, app }
}

function clusterHeaderCount(view: string, expanded?: boolean): number {
  const glyph = expanded === undefined ? '(?:▸|▾)' : expanded ? '▾' : '▸'
  return view.split('\n').filter(line => new RegExp(`^\\s*${glyph} .*Context ·`).test(line)).length
}

function workHeaderCount(view: string, expanded?: boolean): number {
  const glyph = expanded === undefined ? '(?:▸|▾)' : expanded ? '▾' : '▸'
  // 2026-09-29 historical compaction: a settled think-only span's header
  // identity is `Thought` — still one Work container either way.
  return view.split('\n').filter(line => new RegExp(`^\\s*${glyph} (?:Activity|Thought)(?: | ·|$)`).test(line)).length
}

const ambient = (label: string, form: 'instructions' | 'catalog' | 'snapshot', text: string): TranscriptMessage => ({
  kind: 'system', turn: 1, text, label, context: true,
  contextPresentation: { form, sourceKind: 'plugin', role: 'inject' },
})

function targetFor(message: TranscriptMessage, query: string): {
  query: string
  match: { id: number; turn: number; occurrence: number; source: { kind: 'message' }; sourceOccurrence: number }
  message: TranscriptMessage
} {
  const turn = transcriptTurnOf(message)
  assert.ok(turn !== undefined, 'the fixture search target carries a semantic turn')
  return {
    query,
    match: { id: 0, turn, occurrence: 0, source: { kind: 'message' }, sourceOccurrence: 0 },
    message,
  }
}

// --- 7.3 surface transition while search is open ---------------------------

test('fullscreen cluster reveal -> regular -> dismiss promotes the operable regular owner', async () => {
  const { vt, app } = startApp()
  app.setFullscreen(true)
  const first = ambient('AGENTS.md', 'instructions', 'instructions body')
  const second = ambient('skill-catalog', 'catalog', 'CLUSTER_MEMBER_MARKER')
  app.setTranscript([first, second], new Map())
  await vt.waitForRender()
  assert.equal(clusterHeaderCount(vt.getViewport().join('\n'), false), 1, 'precondition: fullscreen collapses the cluster')

  app.setTranscriptSearchTarget(targetFor(second, 'CLUSTER_MEMBER_MARKER'))
  await vt.waitForRender()
  assert.equal(clusterHeaderCount(vt.getViewport().join('\n'), true), 1, 'the reveal opens the cluster')
  assert.equal(app.expandedContextClusterOwnersForTest().size, 0, 'the reveal is presentation-only')

  // After F6 the regular surface ALSO has an operable cluster owner, so the
  // reveal keeps the header open and the dismissal may promote it.
  app.setFullscreen(false)
  await vt.waitForRender()
  let view = vt.getViewport().join('\n')
  assert.equal(clusterHeaderCount(view, true), 1, `regular keeps the revealed cluster open:\n${view}`)
  assert.ok(view.includes('CLUSTER_MEMBER_MARKER'), 'the searched member is visible')

  app.finishTranscriptSearchPresentation(new Set(), { preserveCurrentReveal: true })
  await vt.waitForRender()
  assert.deepEqual(app.expandedContextClusterOwnersForTest(), new Set([first]), 'the operable regular owner is promoted on dismiss')

  app.setFullscreen(true)
  await vt.waitForRender()
  view = vt.getViewport().join('\n')
  assert.equal(clusterHeaderCount(view, true), 1, `the promoted owner survives the surface switch:\n${view}`)
  assert.ok(view.includes('CLUSTER_MEMBER_MARKER'), `the member stays visible:\n${view}`)
})

test('regular search -> fullscreen -> dismiss keeps a reachable, operable owner', async () => {
  const { vt, app } = startApp()
  const first = ambient('AGENTS.md', 'instructions', 'instructions body')
  const second = ambient('skill-catalog', 'catalog', 'CLUSTER_MEMBER_MARKER')
  app.setTranscript([first, second], new Map())
  await vt.waitForRender()
  // Regular: after F6 the collapsed cluster header has a real keyboard owner.
  assert.equal(clusterHeaderCount(vt.getViewport().join('\n'), false), 1)

  app.setTranscriptSearchTarget(targetFor(second, 'CLUSTER_MEMBER_MARKER'))
  await vt.waitForRender()
  assert.equal(clusterHeaderCount(vt.getViewport().join('\n'), true), 1, 'the reveal opens the regular cluster')
  app.setFullscreen(true)
  await vt.waitForRender()
  let view = vt.getViewport().join('\n')
  assert.equal(clusterHeaderCount(view, true), 1, `the capability is rechecked: the cluster opens on fullscreen:\n${view}`)
  assert.ok(view.includes('CLUSTER_MEMBER_MARKER'), 'the matched member is not hidden without an affordance')

  app.finishTranscriptSearchPresentation(new Set(), { preserveCurrentReveal: true })
  await vt.waitForRender()
  assert.deepEqual(app.expandedContextClusterOwnersForTest(), new Set([first]), 'the operable fullscreen owner is promoted on dismiss')
  view = vt.getViewport().join('\n')
  assert.equal(clusterHeaderCount(view, true), 1, `the promoted cluster stays open:\n${view}`)
  assert.ok(view.includes('CLUSTER_MEMBER_MARKER'))
})

// --- 7.1 regular cluster repeat search/dismiss ------------------------------

test('a regular cluster keeps exactly one stable owner across repeated search cycles', async () => {
  const { vt, app } = startApp()
  const first = ambient('AGENTS.md', 'instructions', 'instructions body')
  const second = ambient('skill-catalog', 'catalog', 'CLUSTER_MEMBER_MARKER')
  app.setTranscript([first, second], new Map())
  await vt.waitForRender()
  assert.equal(clusterHeaderCount(vt.getViewport().join('\n'), false), 1, 'the regular cluster renders collapsed')

  for (let cycle = 0; cycle < 2; cycle += 1) {
    app.setTranscriptSearchTarget(targetFor(second, 'CLUSTER_MEMBER_MARKER'))
    await vt.waitForRender()
    assert.equal(app.expandedContextClusterOwnersForTest().size, cycle === 0 ? 0 : 1,
      `cycle ${cycle}: the reveal stays presentation-only`)
    app.finishTranscriptSearchPresentation(new Set(), { preserveCurrentReveal: true })
    await vt.waitForRender()
    assert.deepEqual(app.expandedContextClusterOwnersForTest(), new Set([first]),
      `cycle ${cycle}: the same canonical owner is promoted`)
    assert.ok(vt.getViewport().join('\n').includes('CLUSTER_MEMBER_MARKER'),
      `cycle ${cycle}: the member stays visible:\n${vt.getViewport().join('\n')}`)
  }

  app.setFullscreen(true)
  await vt.waitForRender()
  const view = vt.getViewport().join('\n')
  assert.equal(clusterHeaderCount(view, true), 1,
    `the single promoted owner stays open on the surface switch:\n${view}`)
})

// --- 7.2 fullscreen collapsed cluster vs manual ownership -------------------

test('a manually opened cluster stays open through search reveal and dismiss', async () => {
  const { vt, app } = startApp()
  app.setFullscreen(true)
  const first = ambient('AGENTS.md', 'instructions', 'instructions body')
  const second = ambient('skill-catalog', 'catalog', 'CLUSTER_MEMBER_MARKER')
  app.setTranscript([first, second], new Map())
  await vt.waitForRender()
  app.toggleContextCluster(first)
  await vt.waitForRender()
  assert.equal(app.expandedContextClusterOwnersForTest().has(first), true, 'precondition: the cluster is manually open')

  app.setTranscriptSearchTarget(targetFor(second, 'CLUSTER_MEMBER_MARKER'))
  await vt.waitForRender()
  app.finishTranscriptSearchPresentation(new Set(), { preserveCurrentReveal: true })
  await vt.waitForRender()
  assert.equal(app.expandedContextClusterOwnersForTest().has(first), true, 'search never overwrites user ownership')
  const view = vt.getViewport().join('\n')
  assert.equal(clusterHeaderCount(view, true), 1, `the manually open cluster stays open:\n${view}`)
  assert.ok(view.includes('CLUSTER_MEMBER_MARKER'))
})

// --- 7.4 Work search restoration -------------------------------------------
test('an already-open Work span stays open through search reveal and dismiss', async () => {
  const { vt, app } = startApp()
  const owner: TranscriptMessage = { kind: 'thinking', turn: 1, text: 'open reasoning' }
  const child: TranscriptMessage = { kind: 'tool', turn: 1, name: 'read', args: '{}', result: 'CHILD_MARKER', status: 'ok' }
  app.setTranscript([owner, child], new Map())
  app.setFullscreen(true)
  await vt.waitForRender()
  app.toggleWorkSpan(owner)
  await vt.waitForRender()
  assert.deepEqual(app.expandedWorkOwnersForTest(), new Set([owner]), 'precondition: the span is manually open')
  assert.ok(vt.getViewport().join('\n').includes('Read {}'), 'the open span shows its member card')

  app.setTranscriptSearchTarget(targetFor(child, 'CHILD_MARKER'))
  await vt.waitForRender()
  app.finishTranscriptSearchPresentation(new Set(), { preserveCurrentReveal: true })
  await vt.waitForRender()
  assert.deepEqual(app.expandedWorkOwnersForTest(), new Set([owner]), 'the search dismissal preserves the actual manual owner')
  assert.equal(workHeaderCount(vt.getViewport().join('\n'), true), 1, 'the span stays manually open')
  assert.ok(vt.getViewport().join('\n').includes('Read {}'))
})

test('a closed Work span re-collapses after a search reveal is dismissed', async () => {
  const { vt, app } = startApp()
  const owner: TranscriptMessage = { kind: 'thinking', turn: 1, text: 'closed reasoning' }
  const child: TranscriptMessage = { kind: 'tool', turn: 1, name: 'read', args: '{}', result: 'CHILD_MARKER', status: 'ok' }
  app.setTranscript([owner, child], new Map())
  app.setFullscreen(true)
  await vt.waitForRender()
  assert.equal(workHeaderCount(vt.getViewport().join('\n'), false), 1, 'precondition: the span is collapsed')

  app.setTranscriptSearchTarget(targetFor(child, 'CHILD_MARKER'))
  await vt.waitForRender()
  assert.equal(workHeaderCount(vt.getViewport().join('\n'), true), 1, 'the reveal opens the span')
  app.finishTranscriptSearchPresentation(new Set())
  await vt.waitForRender()
  assert.equal(workHeaderCount(vt.getViewport().join('\n'), true), 0, 'an ordinary dismiss restores the collapsed state')
  assert.equal(app.expandedWorkOwnersForTest().size, 0)
})

// --- 7.5 search during topology mutation ------------------------------------

test('an Assistant boundary during a Work search re-resolves the owning container', async () => {
  const { vt, app } = startApp()
  const firstOwner: TranscriptMessage = { kind: 'thinking', turn: 1, text: 'first run reasoning' }
  const target: TranscriptMessage = { kind: 'tool', turn: 1, name: 'read', args: '{"path":"TARGET_MARKER.ts"}', result: 'read result', status: 'ok' }
  app.setTranscript([firstOwner, target], new Map())
  app.setFullscreen(true)
  await vt.waitForRender()
  app.setTranscriptSearchTarget(targetFor(target, 'TARGET_MARKER'))
  await vt.waitForRender()
  assert.equal(workHeaderCount(vt.getViewport().join('\n'), true), 1, 'the first run is open and shows the target')
  assert.ok(vt.getViewport().join('\n').includes('TARGET_MARKER.ts'), 'the target card exposes its actual path')

  // A Conversation boundary splits the run: the target now belongs to a NEW
  // span whose owner is the target itself. The reveal must re-resolve against
  // the CURRENT projection, never a stale synthetic identity.
  const boundary: TranscriptMessage = { kind: 'assistant', turn: 1, text: 'intermediate narration' }
  app.setTranscript([firstOwner, boundary, target], new Map())
  await vt.waitForRender()
  let view = vt.getViewport().join('\n')
  assert.ok(view.includes('TARGET_MARKER.ts'), `the revealed target card stays reachable after the split:\n${view}`)
  assert.ok(view.includes('intermediate narration'), 'the boundary renders as a standalone row')
  assert.equal(workHeaderCount(view, true), 1, 'exactly the new owning span is open')
  assert.equal(workHeaderCount(view, false), 1, 'the old span stays collapsed')
  assert.equal(app.expandedWorkOwnersForTest().size, 0, 'the reveal is still presentation-only')

  // Dismissal promotes the CURRENT container (the new span owner), never the
  // stale one, so the target row remains user-controllable.
  app.finishTranscriptSearchPresentation(new Set(), { preserveCurrentReveal: true })
  await vt.waitForRender()
  const owners = app.expandedWorkOwnersForTest()
  assert.equal(owners.size, 1)
  assert.equal(owners.has(target), true, 'the promoted owner is the current container owner')
  view = vt.getViewport().join('\n')
  assert.equal(workHeaderCount(view, true), 1, `the promoted span stays open:\n${view}`)
  assert.ok(view.includes('TARGET_MARKER.ts'))
})

test('a Preparing-to-pending transition during search leaves no stale owner target', async () => {
  const { vt, app } = startApp()
  const owner: TranscriptMessage = { kind: 'thinking', turn: 1, text: 'run reasoning' }
  app.setTranscript([owner], new Map(), undefined, [
    { callId: 'p-topology', argumentBytes: 3, turn: 1, step: 0, index: 0, name: 'bash', summary: 'topology call' },
  ])
  app.setFullscreen(true)
  await vt.waitForRender()
  app.setTranscriptSearchTarget(targetFor(owner, 'run reasoning'))
  await vt.waitForRender()
  assert.equal(app.expandedWorkOwnersForTest().size, 0, 'the reveal stays presentation-only')
  assert.equal(workHeaderCount(vt.getViewport().join('\n'), true), 1, 'the owning span actually opens')

  // The live call becomes a PENDING run after the boundary: the search target
  // stays durable, the structural rebuild refreshes geometry, no crash.
  app.setTranscript([
    owner,
    { kind: 'assistant', turn: 1, text: 'boundary' },
  ], new Map(), undefined, [
    { callId: 'p-topology', argumentBytes: 3, turn: 1, step: 0, index: 0, name: 'bash', summary: 'topology call' },
  ])
  await vt.waitForRender()
  const view = vt.getViewport().join('\n')
  assert.ok(view.includes('run reasoning'), `the durable search target stays reachable:\n${view}`)
  assert.ok(view.includes('topology call'), 'the same live call remains visible')
  assert.equal(view.split('\n').filter(line => line.includes('Preparing')).length, 1,
    `the pending Preparing row renders exactly once:\n${view}`)
  assert.equal(app.expandedWorkOwnersForTest().size, 0, 'no stale owner is written by the rebuild')
})
