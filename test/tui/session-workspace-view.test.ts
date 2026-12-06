/**
 * M5-U-D — the ONE pure Session Workspace projection, tested on its own.
 *
 * These cases own the CLASSIFICATION contract only: which single group a
 * listed main Session belongs to, when a pending candidate is a proved need
 * (and when it is only `unverified`), the official Workspace membership and the
 * header's outside-attention truthfulness. Rendering, focus, mouse and
 * lifecycle live in `session-workspace-panel.test.ts` /
 * `session-workspace-lifecycle.test.ts` and fail for different reasons on
 * purpose.
 * @module @xmoon76/dsh-pi-tui/session-workspace-view.test
 */

import assert from 'node:assert/strict'
import test from 'node:test'
import type {
  SessionBrowserAnswerEligibility,
  SessionBrowserArchiveFilter,
  SessionBrowserGroupMode,
  SessionBrowserRow,
  SessionBrowserSortMode,
} from '../../src/app/command/session-browser-presentation.ts'
import type { SessionActivityFact, SessionWorkspaceFact } from '../../src/runtime/session-workspace-facts-port.ts'
import type { SessionBrowserStatusRow } from '../../src/runtime/session-browser-status.ts'
import {
  buildSessionWorkspaceView,
  visibleWorkspaceBrowserRows,
  currentWorkspaceOf,
  owningWorkspaceFolderPath,
  workspaceDefaultExpanded,
  workspaceFolderPath,
  workspaceMembershipOf,
  workspaceOwnDefaultExpanded,
  type SessionWorkspaceScope,
} from '../../src/tui/presentation/session-workspace-view.ts'

const ALL: SessionWorkspaceScope = { kind: 'all' }

function row(id: string, updatedAt: number, extra: Partial<SessionBrowserRow> = {}): SessionBrowserRow {
  return { id, updatedAt, createdAt: updatedAt, cwd: '/ws', live: false, ...extra }
}

function activity(
  sessionId: string,
  extra: Partial<SessionActivityFact> = {},
): SessionActivityFact {
  return {
    sessionId,
    running: undefined,
    pendingKinds: undefined,
    continuedQuestionCallIds: undefined,
    attention: 'unknown',
    attentionSourceState: 'unknown',
    ...extra,
  }
}

function question(sessionId: string, extra: Partial<SessionActivityFact> = {}): SessionActivityFact {
  return activity(sessionId, {
    running: false,
    pendingKinds: ['question'],
    continuedQuestionCallIds: [],
    attention: 'question',
    attentionSourceState: 'known',
    ...extra,
  })
}

function live(sessionId: string, kind: 'question' | 'approval' = 'question'): SessionBrowserAnswerEligibility {
  return { sessionId, kind, live: true }
}

function workspace(
  workspaceId: string,
  sessionIds: readonly string[],
  title = workspaceId,
): SessionWorkspaceFact {
  return { workspaceId, path: `/ws/${workspaceId}`, title, sessionIds }
}

function view(input: {
  readonly rows: readonly SessionBrowserRow[]
  readonly activity?: readonly SessionActivityFact[]
  readonly eligibility?: readonly SessionBrowserAnswerEligibility[]
  readonly status?: ReadonlyMap<string, SessionBrowserStatusRow>
  readonly workspaces?: readonly SessionWorkspaceFact[]
  readonly proven?: boolean
  readonly pinnedSessionIds?: readonly string[]
  readonly scope?: SessionWorkspaceScope
  readonly currentSessionId?: string
  readonly priorIdOrder?: readonly string[]
  readonly archiveFilter?: SessionBrowserArchiveFilter
  readonly groupMode?: SessionBrowserGroupMode
  readonly sortMode?: SessionBrowserSortMode
}) {
  return buildSessionWorkspaceView({
    rows: input.rows,
    archiveFilter: input.archiveFilter,
    groupMode: input.groupMode,
    sortMode: input.sortMode,
    activity: input.activity,
    answerEligibility: input.eligibility,
    status: input.status,
    workspaces: input.workspaces ?? [],
    workspaceBaselineProven: input.proven ?? false,
    pinnedSessionIds: input.pinnedSessionIds ?? [],
    scope: input.scope ?? ALL,
    currentSessionId: input.currentSessionId,
    ...(input.priorIdOrder === undefined ? {} : { priorIdOrder: input.priorIdOrder }),
  })
}

test("manual collapse hides active and current child rows instead of overriding the user's fold", () => {
  const built = view({
    rows: [row('active', 5_000), row('current', 4_000), row('history', 3_000)],
    activity: [activity('active', { running: true, attention: 'none', attentionSourceState: 'known' })],
    workspaces: [workspace('ws-current', ['active', 'current', 'history'])],
    proven: true,
    currentSessionId: 'current',
  })
  const rows = visibleWorkspaceBrowserRows(built, {
    expanded: new Map([['ws-current', false]]),
    historyLimit: new Map(),
  }, 'active', 'current')
  assert.deepEqual(rows.map(row => row.id), ['workspace:ws-current'])
  assert.equal(rows[0]?.kind, 'folder')
  if (rows[0]?.kind === 'folder') assert.deepEqual([rows[0].needs, rows[0].working, rows[0].total], [0, 1, 3])
})


test('official Workspace groups expose active sessions and keep ordinary history behind Show more', () => {
  const built = view({
    rows: [row('current-active', 5_000), row('current-old', 4_000), row('other-old', 3_000)],
    activity: [
      activity('current-active', { running: true, attention: 'none', attentionSourceState: 'known' }),
      activity('current-old', { attention: 'none', attentionSourceState: 'known' }),
      activity('other-old', { attention: 'none', attentionSourceState: 'known' }),
    ],
    workspaces: [workspace('ws-current', ['current-active', 'current-old']), workspace('ws-other', ['other-old'])],
    proven: true,
    currentSessionId: 'current-active',
  })
  const rows = visibleWorkspaceBrowserRows(built, { expanded: new Map(), historyLimit: new Map() }, 'current-active', 'current-active')
  assert.deepEqual(rows.map(row => row.id), [
    'workspace:ws-current', 'session:current-active', 'session:current-old', 'workspace:ws-other',
  ])
  assert.equal(rows[0]!.kind, 'folder')
  assert.equal(rows[3]!.kind, 'folder')
  if (rows[3]?.kind === 'folder') assert.equal(rows[3].expanded, false, 'an inactive non-current Workspace starts as a Folder header only')
})

test('Needs attention → Working → Recent: one row per Session, ordered by official updatedAt', () => {
  const built = view({
    rows: [
      row('session-needs', 1_000),
      row('session-working', 3_000),
      row('session-recent', 2_000),
      row('session-needs-running', 500),
    ],
    activity: [
      question('session-needs', { running: false }),
      question('session-needs-running', { running: true }),
      activity('session-working', { running: true, attention: 'none', attentionSourceState: 'known' }),
      activity('session-recent', { attention: 'none', attentionSourceState: 'known' }),
    ],
    eligibility: [live('session-needs'), live('session-needs-running')],
  })
  assert.deepEqual(built.groups.map(group => group.kind), ['needs', 'working', 'recent'])
  // Within Needs the newer official updatedAt comes first even though the
  // running one is oldest: the group is ONE list, not two buckets.
  assert.deepEqual(built.groups[0]!.ids, ['session-needs', 'session-needs-running'])
  assert.deepEqual(built.groups[1]!.ids, ['session-working'])
  assert.deepEqual(built.groups[2]!.ids, ['session-recent'])
  assert.deepEqual(built.listIds, ['session-needs', 'session-needs-running', 'session-working', 'session-recent'])
  // A Needs row that is also running keeps ONE row and reports the sub-fact.
  const needsRunning = built.rowsById.get('session-needs-running')!
  assert.equal(needsRunning.group, 'needs')
  assert.equal(needsRunning.running, true)
  assert.equal(needsRunning.pending, 'question')
  assert.equal(needsRunning.answerable, true)
})

test('a pending candidate without THIS Client\'s answerability proof is unverified, never Needs', () => {
  const built = view({
    rows: [row('session-x', 1_000), row('session-y', 2_000)],
    activity: [question('session-x'), question('session-y')],
    // No eligibility view at all: no official answer composition here (Direct).
  })
  for (const id of ['session-x', 'session-y']) {
    const fact = built.rowsById.get(id)!
    assert.equal(fact.answerable, false)
    assert.equal(fact.pending, 'unverified')
    assert.equal(fact.group, 'recent')
  }
  assert.deepEqual(built.groups.map(group => group.kind), ['recent'])
  // A live eligibility for a DIFFERENT Session proves nothing about this one.
  const other = view({
    rows: [row('session-x', 1_000)],
    activity: [question('session-x')],
    eligibility: [live('session-elsewhere')],
  })
  assert.equal(other.rowsById.get('session-x')!.answerable, false)
  assert.equal(other.rowsById.get('session-x')!.pending, 'unverified')
})

test('live Approval/Question tokens are independent of Activity; a continued candidate still needs exact proof and capability', () => {
  const built = view({
    rows: [row('session-approval', 3_000), row('session-continued', 2_000), row('session-live-question', 1_000)],
    activity: [
      activity('session-approval', { running: false, attention: 'unknown', attentionSourceState: 'denied' }),
      activity('session-continued', {
        running: false,
        pendingKinds: [],
        continuedQuestionCallIds: ['call-continued'],
        attention: 'question',
        attentionSourceState: 'known',
      }),
      activity('session-live-question', { running: false, attention: 'unknown', attentionSourceState: 'unknown' }),
    ],
    eligibility: [live('session-approval', 'approval'), live('session-live-question')],
  })
  assert.equal(built.rowsById.get('session-approval')!.answerable, true)
  assert.equal(built.rowsById.get('session-approval')!.pending, 'approval')
  assert.equal(built.rowsById.get('session-live-question')!.answerable, true)
  assert.equal(built.rowsById.get('session-live-question')!.pending, 'question')
  // A continued call has no forwarded token: its official candidate proof plus
  // this composition's answer capability is what makes it answerable.
  assert.equal(built.rowsById.get('session-continued')!.answerable, true)
  assert.equal(built.rowsById.get('session-continued')!.pending, 'late-answer')
})

test('live token precedence is Approval before Question, and plan-review requires every token of that invocation', () => {
  const rows = [row('session-multi', 1_000), row('session-mixed', 2_000), row('session-mismatch', 3_000)]
  const built = view({
    rows,
    eligibility: [
      live('session-multi'),
      { sessionId: 'session-multi', kind: 'approval', live: true },
      { sessionId: 'session-mixed', kind: 'question', subtype: 'plan-review', live: true },
      live('session-mixed'),
      { sessionId: 'elsewhere', kind: 'question', subtype: 'plan-review', live: true },
    ],
  })
  assert.equal(built.rowsById.get('session-multi')!.pending, 'approval')
  assert.equal(built.rowsById.get('session-mixed')!.pending, 'question')
  assert.equal(built.rowsById.get('session-mismatch')!.pending, 'unknown')
  assert.equal(built.rowsById.get('session-mismatch')!.answerable, false)
})

test('a continued call with an unknown inbox stays unverified: no candidate proof, no Needs', () => {
  const built = view({
    rows: [row('session-x', 1_000)],
    activity: [activity('session-x', {
      running: false,
      pendingKinds: [],
      continuedQuestionCallIds: undefined,
      attention: 'question',
      attentionSourceState: 'known',
    })],
    eligibility: [],
  })
  assert.equal(built.rowsById.get('session-x')!.answerable, false)
  assert.equal(built.rowsById.get('session-x')!.pending, 'unverified')
})

test('running true + unknown pending is Working; running unknown stays Recent with Running unknown', () => {
  const built = view({
    rows: [row('session-working', 2_000), row('session-unknown', 1_000)],
    activity: [
      activity('session-working', { running: true }),
      activity('session-unknown', { running: undefined }),
    ],
  })
  assert.equal(built.rowsById.get('session-working')!.group, 'working')
  assert.equal(built.rowsById.get('session-working')!.pending, 'unknown')
  assert.equal(built.rowsById.get('session-unknown')!.group, 'recent')
  assert.equal(built.rowsById.get('session-unknown')!.running, undefined)
  assert.equal(built.rowsById.get('session-unknown')!.pending, 'unknown')
})

test('denied/unavailable/absent Activity stays truthful, while an independent live token still proves Needs', () => {
  const built = view({
    rows: [row('session-denied', 4_000), row('session-unavailable', 3_000), row('session-missing', 2_000), row('session-none', 1_000)],
    activity: [
      activity('session-denied', { attention: 'unknown', attentionSourceState: 'denied' }),
      activity('session-unavailable', { attention: 'unknown', attentionSourceState: 'unavailable' }),
      activity('session-none', { attention: 'none', attentionSourceState: 'known' }),
    ],
  })
  assert.equal(built.rowsById.get('session-denied')!.pending, 'denied')
  assert.equal(built.rowsById.get('session-unavailable')!.pending, 'unavailable')
  assert.equal(built.rowsById.get('session-missing')!.pending, 'unknown')
  assert.equal(built.rowsById.get('session-missing')!.source, 'unknown')
  assert.equal(built.rowsById.get('session-none')!.pending, 'none')
  assert.equal(built.rowsById.get('session-none')!.source, 'known')
  assert.deepEqual(built.groups.map(group => group.kind), ['recent'])
  const token = view({
    rows: [row('session-denied', 4_000)],
    activity: [activity('session-denied', { attention: 'unknown', attentionSourceState: 'denied' })],
    eligibility: [live('session-denied')],
  })
  assert.equal(token.rowsById.get('session-denied')!.pending, 'question')
  assert.equal(token.rowsById.get('session-denied')!.answerable, true)
  assert.equal(token.rowsById.get('session-denied')!.group, 'needs')
})

test('same title/cwd/age rows keep distinct ids, and a subagent child never enters the list', () => {
  const built = view({
    rows: [
      row('session-a', 1_000, { title: 'Fix pipeline', cwd: '/app', origin: undefined }),
      row('session-b', 1_000, { title: 'Fix pipeline', cwd: '/app' }),
      row('session-child', 5_000, { title: 'Fix pipeline', cwd: '/app', origin: 'subagent' }),
    ],
    activity: [activity('session-a', { attention: 'none', attentionSourceState: 'known' })],
  })
  assert.deepEqual(built.listIds, ['session-a', 'session-b'])
  assert.equal(built.rowsById.has('session-child'), false)
})

test('known quiet blanks are hidden, including the committed current row, and its Workspace is derived before the skip', () => {
  const rows = [
    row('session-current-blank', 7_000, { blank: true }),
    row('session-other-blank', 6_000, { blank: true }),
    row('session-needs-blank', 5_000, { blank: true }),
    row('session-working-blank', 4_000, { blank: true }),
    row('session-started', 3_000, { blank: false }),
    row('session-unknown', 2_000),
  ]
  const workspaces = [workspace('ws-current', rows.map(entry => entry.id))]
  const built = view({
    rows,
    workspaces,
    proven: true,
    currentSessionId: 'session-current-blank',
    activity: [
      question('session-needs-blank'),
      activity('session-working-blank', { running: true, attention: 'none', attentionSourceState: 'known' }),
      activity('session-started', { attention: 'none', attentionSourceState: 'known' }),
      activity('session-unknown', { attention: 'none', attentionSourceState: 'known' }),
    ],
    eligibility: [live('session-needs-blank')],
    status: new Map([
      ['session-other-blank', { sessionId: 'session-other-blank', main: true, running: false, completionUnread: true }],
    ]),
  })

  assert.equal(built.currentWorkspaceId, 'ws-current')
  assert.equal(built.currentQuietBlankWorkspaceId, 'ws-current',
    'the hidden current blank derives its ONE proved official Workspace in the SAME pass')
  assert.deepEqual(built.listIds, [
    'session-needs-blank', 'session-working-blank', 'session-started', 'session-unknown',
  ])
  assert.equal(built.rowsById.has('session-current-blank'), false, 'the committed current quiet blank is NOT browsable')
  assert.equal(built.rowsById.has('session-other-blank'), false, 'unread alone never makes a known blank browsable')
  assert.equal(built.groups[0]?.ids.length, 4, 'the visible corpus, not the raw roster, owns the group count')

  const visible = visibleWorkspaceBrowserRows(
    built,
    { expanded: new Map(), historyLimit: new Map([['ws-current', 1]]) },
    'session-current-blank',
    'session-current-blank',
  )
  assert.ok(visible.every(entry => entry.kind !== 'session' || entry.sessionId !== 'session-current-blank'),
    'the hidden current blank is never forced back by the watermark/current inputs')
  assert.equal(visible.find(entry => entry.kind === 'folder')?.total, 4,
    'the hidden current blank is excluded from the Workspace quota/count')
  assert.deepEqual(visible.filter(entry => entry.kind === 'session').map(entry => entry.sessionId), [
    'session-needs-blank', 'session-working-blank', 'session-started',
  ], 'active exceptions bypass history quotas; ordinary history remains watermarked')
})

test('the hidden current blank Workspace marker is derived per snapshot and never outlives its proof', () => {
  const base = [row('current-blank', 1_000, { blank: true }), row('peer', 900)]
  const workspaces = [workspace('ws-a', ['current-blank', 'peer'])]
  const quiet = view({ rows: base, workspaces, proven: true, currentSessionId: 'current-blank' })
  assert.equal(quiet.currentQuietBlankWorkspaceId, 'ws-a')
  assert.equal(quiet.listIds.includes('current-blank'), false)

  const working = view({
    rows: base,
    workspaces,
    proven: true,
    currentSessionId: 'current-blank',
    activity: [activity('current-blank', { running: true, attention: 'none', attentionSourceState: 'known' })],
  })
  assert.equal(working.currentQuietBlankWorkspaceId, undefined, 'a real Working current row paints its own Current marker')
  assert.equal(working.rowsById.get('current-blank')?.isCurrent, true)

  const unread = view({
    rows: base,
    workspaces,
    proven: true,
    currentSessionId: 'current-blank',
    status: new Map([
      ['current-blank', { sessionId: 'current-blank', main: true, running: false, completionUnread: true }],
    ]),
  })
  assert.equal(unread.currentQuietBlankWorkspaceId, 'ws-a', 'unread alone never upgrades a blank row')
  assert.equal(unread.listIds.includes('current-blank'), false)

  const nonblank = view({
    rows: [row('current-blank', 1_000, { blank: false })],
    workspaces,
    proven: true,
    currentSessionId: 'current-blank',
  })
  assert.equal(nonblank.currentQuietBlankWorkspaceId, undefined, 'a non-blank current row needs no New marker')

  const ambiguous = view({
    rows: base,
    workspaces: [workspace('ws-a', ['current-blank', 'peer']), workspace('ws-b', ['current-blank'])],
    proven: true,
    currentSessionId: 'current-blank',
  })
  assert.equal(ambiguous.currentQuietBlankWorkspaceId, undefined, 'ambiguous membership never fabricates a New marker')

  const unproven = view({ rows: base, proven: false, currentSessionId: 'current-blank' })
  assert.equal(unproven.currentQuietBlankWorkspaceId, undefined, 'an unproven baseline never fabricates a Workspace')

  const archived = view({
    rows: [row('current-blank', 1_000, { blank: true, archive: 'archived' }), row('peer', 900)],
    workspaces,
    proven: true,
    currentSessionId: 'current-blank',
  })
  assert.equal(archived.currentQuietBlankWorkspaceId, undefined,
    'an archived current blank never receives a writable Current marker')

  const only = view({
    rows: base,
    workspaces,
    proven: true,
    currentSessionId: 'current-blank',
    archiveFilter: 'only',
  })
  assert.equal(only.currentQuietBlankWorkspaceId, undefined,
    'Only never moves Current onto a hidden Folder')

  const nextOnly = view({
    rows: [row('peer', 900)],
    workspaces,
    proven: true,
    currentSessionId: undefined,
  })
  assert.equal(nextOnly.currentQuietBlankWorkspaceId, undefined, 'no committed current Session means no hidden-current proof')
})

test('a root predecessor never outvotes the accepted parent Activity authority', () => {
  const built = view({
    rows: [row('session-parent', 3_000), row('session-child-parent', 2_000)],
    activity: [
      activity('session-parent', { running: false, attention: 'none', attentionSourceState: 'known' }),
      activity('session-child-parent', { running: false, runningChildren: 2, attention: 'none', attentionSourceState: 'known' }),
    ],
    status: new Map([
      ['session-parent', { sessionId: 'session-parent', main: true, running: true, completionUnread: false }],
    ]),
  })
  assert.equal(built.rowsById.get('session-parent')?.priority, 'recent', 'a stale root true cannot relabel an accepted idle parent')
  assert.equal(built.rowsById.get('session-child-parent')?.priority, 'working', 'only a proven child positive makes a parent Working')
})

test('an exact continued candidate without answer-capability presence is never a Needs row', () => {
  const activityFact = activity('session-continued', {
    running: false,
    continuedQuestionCallIds: ['call-continued'],
    attention: 'question',
    attentionSourceState: 'known',
  })
  const without = view({ rows: [row('session-continued', 1_000)], activity: [activityFact] })
  assert.equal(without.rowsById.get('session-continued')?.pending, 'unverified')
  assert.equal(without.rowsById.get('session-continued')?.answerable, false)
  const withCapability = view({ rows: [row('session-continued', 1_000)], activity: [activityFact], eligibility: [] })
  assert.equal(withCapability.rowsById.get('session-continued')?.pending, 'late-answer')
  assert.equal(withCapability.rowsById.get('session-continued')?.answerable, true)
})

test('Needs > Working > unread > recent, with child positives and a client-root unread bit', () => {
  const built = view({
    rows: [
      row('needs', 4_000), row('working', 3_000), row('unread', 2_000), row('recent', 1_000),
    ],
    eligibility: [live('needs')],
    activity: [
      question('needs'),
      activity('working', { running: false, runningChildren: 2, attention: 'none', attentionSourceState: 'known' }),
    ],
    status: new Map([
      ['unread', { sessionId: 'unread', main: true, running: false, completionUnread: true }],
    ]),
  })
  assert.deepEqual(built.listIds, ['needs', 'working', 'unread', 'recent'])
  assert.equal(built.rowsById.get('working')?.childRunning, 2)
  assert.equal(built.rowsById.get('working')?.running, false, 'a child positive never becomes parent running')
  assert.equal(built.rowsById.get('unread')?.completionUnread, true)
  assert.equal(built.rowsById.get('recent')?.priority, 'recent')
})

test('a manually collapsed folder counts a proved unread row as the only visible reminder', () => {
  const built = view({
    rows: [row('session-unread', 2_000)],
    activity: [activity('session-unread', { running: false, attention: 'none', attentionSourceState: 'known' })],
    status: new Map([
      ['session-unread', { sessionId: 'session-unread', main: true, running: false, completionUnread: true }],
    ]),
    workspaces: [workspace('ws-a', ['session-unread'])],
    proven: true,
  })
  const rows = visibleWorkspaceBrowserRows(built, { expanded: new Map([['ws-a', false]]), historyLimit: new Map() })
  assert.equal(rows.length, 1)
  if (rows[0]?.kind === 'folder') assert.equal(rows[0].unread, 1)
  else assert.fail('the collapsed folder is the only painted row')
})

test('unread never widens a quiet blank or search eligibility', () => {
  const blank = row('blank', 3_000, { blank: true })
  const built = view({
    rows: [blank],
    status: new Map([
      ['blank', { sessionId: 'blank', main: true, running: false, completionUnread: true }],
    ]),
  })
  assert.equal(built.rowsById.has('blank'), false, 'unread alone does not force a quiet blank back into Browse')
  assert.equal(buildSessionWorkspaceView({
    rows: [blank], activity: undefined, answerEligibility: undefined, workspaces: [],
    workspaceBaselineProven: false, pinnedSessionIds: [], scope: ALL, currentSessionId: undefined,
  }).listIds.length, 0)
})

test('flat fallback preserves official order after blank admission', () => {
  const built = view({
    rows: [
      row('session-quiet', 5_000, { blank: true }),
      row('session-started', 4_000, { blank: false }),
      row('session-unknown', 3_000),
    ],
  })
  assert.deepEqual(built.listIds, ['session-started', 'session-unknown'])
})

test('the official Workspace membership is proved, ambiguous or unassigned — never guessed', () => {
  const workspaces = [
    workspace('ws-a', ['session-a', 'session-ambiguous']),
    workspace('ws-b', ['session-b', 'session-ambiguous']),
  ]
  assert.equal(currentWorkspaceOf(workspaces, 'session-a'), 'ws-a')
  assert.equal(currentWorkspaceOf(workspaces, 'session-ambiguous'), undefined)
  assert.equal(currentWorkspaceOf(workspaces, undefined), undefined)
  assert.deepEqual(workspaceMembershipOf(workspaces, 'session-a', true), { kind: 'assigned', workspaceIds: ['ws-a'] })
  assert.deepEqual(workspaceMembershipOf(workspaces, 'session-ambiguous', true), {
    kind: 'ambiguous',
    workspaceIds: ['ws-a', 'ws-b'],
  })
  assert.deepEqual(workspaceMembershipOf(workspaces, 'session-cold', true), { kind: 'unassigned' })
  // Without a valid baseline NOTHING is unassigned: the absence of membership
  // is not a proved fact.
  assert.deepEqual(workspaceMembershipOf(workspaces, 'session-cold', false), { kind: 'unknown' })

  const built = view({
    rows: [row('session-a', 4_000), row('session-ambiguous', 3_000), row('session-cold', 2_000)],
    workspaces,
    proven: true,
    scope: { kind: 'workspace', workspaceId: 'ws-a' },
  })
  assert.deepEqual(built.listIds, ['session-a', 'session-ambiguous'])

  const unassigned = view({
    rows: [row('session-a', 4_000), row('session-ambiguous', 3_000), row('session-cold', 2_000)],
    workspaces,
    proven: true,
    scope: { kind: 'unassigned' },
  })
  assert.deepEqual(unassigned.listIds, ['session-cold'])

  const unproven = view({
    rows: [row('session-cold', 2_000)],
    workspaces,
    proven: false,
    scope: { kind: 'unassigned' },
  })
  assert.deepEqual(unproven.listIds, [])
})

test('outside attention is a count only when every outside candidate is proved', () => {
  const rows = [row('session-in', 4_000), row('session-out-needs', 3_000), row('session-out-unknown', 2_000)]
  const workspaces = [workspace('ws-a', ['session-in'])]
  const base = {
    rows,
    workspaces,
    proven: true,
    scope: { kind: 'workspace', workspaceId: 'ws-a' } as const,
  }
  const counted = view({
    ...base,
    activity: [
      activity('session-in', { attention: 'none', attentionSourceState: 'known' }),
      question('session-out-needs'),
      activity('session-out-unknown', { attention: 'none', attentionSourceState: 'known' }),
    ],
    eligibility: [live('session-out-needs')],
  })
  assert.deepEqual(counted.outsideAttention, { kind: 'count', count: 1 })

  const unproved = view({
    ...base,
    activity: [
      activity('session-in', { attention: 'none', attentionSourceState: 'known' }),
      question('session-out-needs'),
      activity('session-out-unknown', { attention: 'none', attentionSourceState: 'known' }),
    ],
    // No eligibility: the outside need is only a candidate, so "0" is unproved.
    eligibility: [],
  })
  assert.deepEqual(unproved.outsideAttention, { kind: 'unknown' })

  const zero = view({
    ...base,
    activity: [
      activity('session-in', { attention: 'none', attentionSourceState: 'known' }),
      activity('session-out-needs', { attention: 'none', attentionSourceState: 'known' }),
      activity('session-out-unknown', { attention: 'none', attentionSourceState: 'known' }),
    ],
    eligibility: [],
  })
  assert.deepEqual(zero.outsideAttention, { kind: 'count', count: 0 })

  const allScope = view({ ...base, scope: ALL })
  assert.deepEqual(allScope.outsideAttention, { kind: 'none' })
})

test('equal updatedAt keeps the roster order, and the previous order breaks the tie on refresh', () => {
  const rows = [row('session-a', 5_000), row('session-b', 5_000), row('session-c', 5_000)]
  const stable = view({ rows, activity: rows.map(entry => activity(entry.id, { attention: 'none', attentionSourceState: 'known' })) })
  assert.deepEqual(stable.listIds, ['session-a', 'session-b', 'session-c'])
  const reordered = view({
    rows,
    priorIdOrder: ['session-c', 'session-a', 'session-b'],
    activity: rows.map(entry => activity(entry.id, { attention: 'none', attentionSourceState: 'known' })),
  })
  assert.deepEqual(reordered.listIds, ['session-c', 'session-a', 'session-b'])
})

test('a proven pin set leads each group in its own MRU order across Activity priorities', () => {
  const rows = [
    row('unpinned-needs', 9_000),
    row('recent-a', 8_000),
    row('pinned-recent', 7_000),
    row('pinned-working', 6_000),
    row('pinned-needs', 5_000),
  ]
  const built = view({
    rows,
    activity: [
      question('unpinned-needs'),
      question('pinned-needs'),
      activity('pinned-working', { running: true, attention: 'none', attentionSourceState: 'known' }),
      activity('recent-a', { attention: 'none', attentionSourceState: 'known' }),
      activity('pinned-recent', { attention: 'none', attentionSourceState: 'known' }),
    ],
    eligibility: [live('unpinned-needs'), live('pinned-needs')],
    workspaces: [workspace('ws-a', rows.map(entry => entry.id))],
    proven: true,
    pinnedSessionIds: ['pinned-recent', 'pinned-working', 'pinned-needs'],
  })
  // The pinned section is the official MRU list, not Activity then time; every
  // unpinned row keeps the original Activity -> updatedAt -> roster order.
  assert.deepEqual(built.groups[0]!.ids, [
    'pinned-recent', 'pinned-working', 'pinned-needs', 'unpinned-needs', 'recent-a',
  ])
  assert.equal(built.rowsById.get('pinned-recent')!.pin, 'pinned')
  assert.equal(built.rowsById.get('pinned-working')!.pin, 'pinned')
  assert.equal(built.rowsById.get('pinned-needs')!.pin, 'pinned')
  assert.equal(built.rowsById.get('unpinned-needs')!.pin, 'unpinned')
  assert.equal(built.rowsById.get('pinned-needs')!.priority, 'needs',
    'leading never relabels the real Activity priority')

  const visible = visibleWorkspaceBrowserRows(built, { expanded: new Map(), historyLimit: new Map() })
  assert.deepEqual(visible.filter(entry => entry.kind === 'session').map(entry => entry.sessionId), [
    'pinned-recent', 'pinned-working', 'pinned-needs', 'unpinned-needs',
  ], 'a pinned ordinary row is visible beyond the zero non-current watermark and costs no quota')
  assert.ok(visible.some(entry => entry.kind === 'showMore'), 'Show more counts the remaining ordinary rows')

  const unpinned = view({
    rows,
    activity: [
      question('unpinned-needs'),
      question('pinned-needs'),
      activity('pinned-working', { running: true, attention: 'none', attentionSourceState: 'known' }),
    ],
    eligibility: [live('unpinned-needs'), live('pinned-needs')],
    workspaces: [workspace('ws-a', rows.map(entry => entry.id))],
    proven: true,
    pinnedSessionIds: [],
  })
  assert.deepEqual(unpinned.groups[0]!.ids, [
    'unpinned-needs', 'pinned-needs', 'pinned-working', 'recent-a', 'pinned-recent',
  ], 'unpin restores the ordinary Activity -> updatedAt -> roster order')
  assert.ok([...unpinned.rowsById.values()].every(fact => fact.pin === 'unpinned'))
})

test('a legal pin default-expands its inactive Folder without consuming ordinary history', () => {
  const ordinary = Array.from({ length: 10 }, (_, index) => row(`ordinary-${index}`, 9_000 - index))
  const rows = [row('pinned-ordinary', 1_000), row('pinned-second', 900), ...ordinary]
  const built = view({
    rows,
    workspaces: [workspace('ws-b', rows.map(entry => entry.id))],
    proven: true,
    pinnedSessionIds: ['pinned-ordinary', 'pinned-second'],
  })
  assert.equal(built.groups[0]!.ids.slice(0, 2).join(','), 'pinned-ordinary,pinned-second',
    'the two pinned ordinary rows lead by official MRU')
  const visible = visibleWorkspaceBrowserRows(built, { expanded: new Map(), historyLimit: new Map() })
  const folder = visible[0]
  assert.equal(folder?.kind, 'folder')
  if (folder?.kind === 'folder') assert.equal(folder.expanded, true,
    'an otherwise inactive Folder defaults open when it has a legal pinned row')
  assert.deepEqual(visible.filter(entry => entry.kind === 'session').map(entry => entry.sessionId), [
    'pinned-ordinary', 'pinned-second',
  ], 'the zero non-current watermark hides ordinary rows but never a pinned one')
  const more = visible.find(entry => entry.kind === 'showMore')
  assert.equal(more?.kind === 'showMore' ? more.remaining : undefined, 10,
    'Show more counts only the unpinned ordinary rows')

  const collapsed = visibleWorkspaceBrowserRows(built, {
    expanded: new Map([['ws-b', false]]),
    historyLimit: new Map(),
  })
  assert.deepEqual(collapsed.map(entry => entry.id), ['workspace:ws-b'],
    'explicit collapse still wins over the pin default-expansion')

  const expandedLimit = visibleWorkspaceBrowserRows(built, {
    expanded: new Map([['ws-b', true]]),
    historyLimit: new Map([['ws-b', 3]]),
  })
  assert.deepEqual(expandedLimit.filter(entry => entry.kind === 'session').map(entry => entry.sessionId), [
    'pinned-ordinary', 'pinned-second', 'ordinary-0', 'ordinary-1', 'ordinary-2',
  ], 'the limit reveals ordinary rows after the ordered pin section')
  const remaining = expandedLimit.find(entry => entry.kind === 'showMore')
  assert.equal(remaining?.kind === 'showMore' ? remaining.remaining : undefined, 7)

  const withoutPin = view({
    rows,
    workspaces: [workspace('ws-b', rows.map(entry => entry.id))],
    proven: true,
    pinnedSessionIds: [],
  })
  const collapsedByDefault = visibleWorkspaceBrowserRows(withoutPin, { expanded: new Map(), historyLimit: new Map() })
  assert.deepEqual(collapsedByDefault.map(entry => entry.id), ['workspace:ws-b'],
    'without a pinned row the inactive Folder keeps its collapsed default')
})

test('unknown, unproven and archived pin facts never fabricate a marker or reorder', () => {
  const rows = [row('session-b', 900), row('session-a', 1_000)]
  const unproven = view({
    rows,
    proven: false,
    pinnedSessionIds: ['session-b'],
  })
  assert.ok([...unproven.rowsById.values()].every(fact => fact.pin === 'unknown'),
    'an unproven baseline never converts a pin id into a row fact')
  assert.deepEqual(unproven.listIds, ['session-a', 'session-b'], 'the flat fallback keeps its official order')

  const archived = view({
    rows: [row('archived-but-stale-pin', 500, { archive: 'archived' }), row('ordinary', 1_000)],
    workspaces: [workspace('ws-a', ['archived-but-stale-pin', 'ordinary'])],
    proven: true,
    pinnedSessionIds: ['archived-but-stale-pin'],
    archiveFilter: 'show',
  })
  assert.equal(archived.rowsById.get('archived-but-stale-pin')!.archive, 'archived')
  assert.equal(archived.rowsById.get('archived-but-stale-pin')!.pin, 'unknown',
    'archive takes precedence over a stale pin frame')
  assert.deepEqual(archived.groups[0]!.ids, ['ordinary', 'archived-but-stale-pin'],
    'an archived row never leads through a stale pin id')

  const blank = view({
    rows: [row('quiet-blank', 500, { blank: true }), row('ordinary', 400)],
    workspaces: [workspace('ws-a', ['quiet-blank', 'ordinary'])],
    proven: true,
    pinnedSessionIds: ['quiet-blank'],
  })
  assert.equal(blank.rowsById.has('quiet-blank'), false, 'a pinned quiet blank never revives an independent row')
  const visible = visibleWorkspaceBrowserRows(blank, { expanded: new Map(), historyLimit: new Map() })
  const folder = visible[0]
  if (folder?.kind === 'folder') assert.equal(folder.expanded, false,
    'a hidden pinned blank does not default-expand its Folder')
})

test('Updated orders by official updatedAt only while the proven pin MRU still leads', () => {
  const rows = [
    row('needs-old', 1_000),
    row('working-new', 4_000),
    row('recent-mid', 3_000),
    row('pinned-old', 500),
    row('pinned-new', 900),
    row('tie-a', 2_000),
    row('tie-b', 2_000),
  ]
  const facts = [
    question('needs-old'),
    activity('working-new', { running: true, attention: 'none', attentionSourceState: 'known' }),
    activity('pinned-old', { attention: 'none', attentionSourceState: 'known' }),
    activity('pinned-new', { attention: 'none', attentionSourceState: 'known' }),
  ]
  const built = view({
    rows,
    activity: facts,
    eligibility: [live('needs-old')],
    workspaces: [workspace('ws-a', rows.map(entry => entry.id))],
    proven: true,
    pinnedSessionIds: ['pinned-old', 'pinned-new'],
    sortMode: 'updated',
  })
  assert.deepEqual(built.groups[0]!.ids, [
    'pinned-old',
    'pinned-new',
    'working-new',
    'recent-mid',
    'tie-a',
    'tie-b',
    'needs-old',
  ], 'pin MRU leads, then pure updatedAt; priority never reorders')
  assert.equal(built.rowsById.get('needs-old')!.priority, 'needs', 'the real Activity fact is unchanged')
  assert.equal(built.rowsById.get('working-new')!.priority, 'working', 'the real Activity fact is unchanged')

  const tied = view({
    rows: [row('tie-a', 2_000), row('tie-b', 2_000)],
    activity: [
      activity('tie-a', { attention: 'none', attentionSourceState: 'known' }),
      activity('tie-b', { attention: 'none', attentionSourceState: 'known' }),
    ],
    sortMode: 'updated',
    priorIdOrder: ['tie-b', 'tie-a'],
  })
  assert.deepEqual(tied.listIds, ['tie-b', 'tie-a'], 'the previous order is the deterministic Updated tie-break')
})

test('the official nearest registered ancestor is the only tree parent', () => {
  // POSIX, Windows drive/UNC separator unify, Host case sensitivity, the
  // strict segment boundary and the POSIX backslash character are all real
  // inputs of the same rule.
  assert.equal(workspaceFolderPath('C:\\repo\\'), 'C:/repo')
  assert.equal(workspaceFolderPath('\\\\server\\share\\'), '//server/share')
  assert.equal(workspaceFolderPath('/repo/a/'), '/repo/a')
  assert.equal(workspaceFolderPath('/repo/a\\b'), '/repo/a\\b')
  assert.equal(owningWorkspaceFolderPath('/repo/a/b', ['/repo', '/repo/a', '/repo/a/b']), '/repo/a')
  assert.equal(owningWorkspaceFolderPath('/repo/ab', ['/repo/a']), undefined, 'same prefix is not an ancestor')
  assert.equal(owningWorkspaceFolderPath('/repo/a/b', ['/repo']), '/repo', 'the nearest registered ancestor wins')
  assert.equal(owningWorkspaceFolderPath('C:\\repo\\sub', ['C:\\repo']), 'C:\\repo')
  assert.equal(owningWorkspaceFolderPath('C:/repo/sub', ['c:/repo']), undefined, 'Host spelling stays case-sensitive')
  assert.equal(owningWorkspaceFolderPath('C:/other', ['/repo']), undefined, 'different dialects never match')
  assert.equal(owningWorkspaceFolderPath('\\\\server\\share\\sub', ['\\\\server\\share']), '\\\\server\\share')
  assert.equal(owningWorkspaceFolderPath('/repo/a\\b', ['/repo/a']), undefined, 'a POSIX backslash is a path character')
})

test('Tree nests only registered descendants, keeps registry sibling order and preserves Current promotion', () => {
  const rows = [
    row('root-session', 7_000, { title: 'Root' }),
    row('child-session', 6_000, { title: 'Child' }),
    row('deep-session', 5_000, { title: 'Deep' }),
    row('sibling-session', 4_000, { title: 'Sibling' }),
    row('other-session', 3_000, { title: 'Other' }),
  ]
  const workspaces: SessionWorkspaceFact[] = [
    { workspaceId: 'ws-x', path: '/repo/x', title: 'X', sessionIds: [] },
    { workspaceId: 'ws-root', path: '/repo/root', title: 'Root', sessionIds: ['root-session'] },
    { workspaceId: 'ws-child', path: '/repo/root/child', title: 'Child', sessionIds: ['child-session'] },
    { workspaceId: 'ws-deep', path: '/repo/root/child/unregistered/deep', title: 'Deep', sessionIds: ['deep-session'] },
    { workspaceId: 'ws-sibling', path: '/repo/root/child2', title: 'Sibling', sessionIds: ['sibling-session'] },
    { workspaceId: 'ws-other', path: '/repo/other', title: 'Other', sessionIds: ['other-session'] },
  ]
  const built = view({
    rows,
    workspaces,
    proven: true,
    currentSessionId: 'deep-session',
    groupMode: 'tree',
  })
  const expanded = new Map([
    ['ws-root', true],
    ['ws-child', true],
    ['ws-deep', true],
    ['ws-sibling', true],
    ['ws-other', true],
  ])
  const historyLimit = new Map([
    ['ws-root', 8],
    ['ws-child', 8],
    ['ws-sibling', 8],
    ['ws-other', 8],
  ])
  const visible = visibleWorkspaceBrowserRows(built, { expanded, historyLimit }, undefined, 'deep-session')
  const folders = visible.filter(entry => entry.kind === 'folder')
  assert.deepEqual(folders.map(entry => [entry.workspaceId, entry.depth, entry.parentWorkspaceId]), [
    ['ws-root', 0, undefined],
    ['ws-child', 1, 'ws-root'],
    ['ws-deep', 2, 'ws-child'],
    ['ws-sibling', 1, 'ws-root'],
    ['ws-x', 0, undefined],
    ['ws-other', 0, undefined],
  ], 'the current ancestor chain leads each sibling list; the unregistered intermediate adds no Folder')
  assert.deepEqual(visible.filter(entry => entry.kind === 'session').map(entry => [entry.sessionId, entry.depth]), [
    ['root-session', 1],
    ['child-session', 2],
    ['deep-session', 3],
    ['sibling-session', 2],
    ['other-session', 1],
  ], 'each Folder paints its own rows before its nested child Folders in registry order')
  assert.equal(workspaceDefaultExpanded(built, 'ws-root'), true, 'the Current ancestor chain defaults open')
  assert.equal(workspaceDefaultExpanded(built, 'ws-child'), true)
  assert.equal(workspaceDefaultExpanded(built, 'ws-deep'), true)
  assert.equal(workspaceOwnDefaultExpanded(built, 'ws-root'), false,
    'the root is expanded only for its descendant: its own ordinary quota stays zero')
  assert.equal(workspaceDefaultExpanded(built, 'ws-sibling'), false)

  const collapsed = visibleWorkspaceBrowserRows(built, {
    expanded: new Map([['ws-root', false]]),
    historyLimit: new Map(),
  }, undefined, 'deep-session')
  assert.deepEqual(collapsed.map(entry => entry.id), [
    'workspace:ws-root',
    'workspace:ws-x',
    'workspace:ws-other',
  ], 'the ancestor collapse hides the whole nested subtree')
})

test('Flat renders the eligible corpus once, with no Folder or quota', () => {
  const rows = [row('old', 1_000), row('new', 5_000), row('middle', 3_000), row('pinned', 500)]
  const built = view({
    rows,
    activity: [
      question('old'),
      activity('new', { running: true, attention: 'none', attentionSourceState: 'known' }),
    ],
    eligibility: [live('old')],
    workspaces: [
      { workspaceId: 'ws-a', path: '/a', title: 'A', sessionIds: ['old', 'new'] },
      { workspaceId: 'ws-b', path: '/b', title: 'B', sessionIds: ['middle', 'pinned'] },
    ],
    proven: true,
    pinnedSessionIds: ['pinned'],
    groupMode: 'flat',
  })
  const visible = visibleWorkspaceBrowserRows(built, { expanded: new Map(), historyLimit: new Map() })
  assert.deepEqual(visible.map(entry => entry.kind), ['session', 'session', 'session', 'session'])
  assert.deepEqual(visible.map(entry => entry.kind === 'session' ? entry.sessionId : undefined), [
    'pinned', 'old', 'new', 'middle',
  ], 'the whole corpus is globally ordered exactly once; the proven pin leads')
  assert.ok(visible.every(entry => entry.kind !== 'session' || entry.depth === 0), 'Flat rows carry no tree depth')
  assert.equal(built.listIds.length, 4)
  assert.equal(new Set(built.listIds).size, 4, 'no duplicate eligible row')

  const updated = view({
    rows,
    workspaces: [
      { workspaceId: 'ws-a', path: '/a', title: 'A', sessionIds: ['old', 'new'] },
      { workspaceId: 'ws-b', path: '/b', title: 'B', sessionIds: ['middle', 'pinned'] },
    ],
    proven: true,
    groupMode: 'flat',
    sortMode: 'updated',
  })
  assert.deepEqual(updated.listIds, ['new', 'middle', 'old', 'pinned'], 'without a proven pin set the same updatedAt order applies')
})

test('synthetic groups stay at the Tree root and never become a registered Folder', () => {
  const rows = [row('assigned', 3_000), row('ambiguous', 2_000), row('unassigned', 1_000)]
  const built = view({
    rows,
    workspaces: [
      { workspaceId: 'ws-a', path: '/a', title: 'A', sessionIds: ['assigned', 'ambiguous'] },
      { workspaceId: 'ws-b', path: '/b', title: 'B', sessionIds: ['ambiguous'] },
    ],
    proven: true,
    groupMode: 'tree',
  })
  const expanded = new Map([['ws-a', true], ['ws-b', true], ['ambiguous', true], ['unassigned', true]])
  const historyLimit = new Map([['ws-a', 8], ['ws-b', 8], ['ambiguous', 8], ['unassigned', 8]])
  const visible = visibleWorkspaceBrowserRows(built, { expanded, historyLimit })
  assert.deepEqual(visible.filter(entry => entry.kind === 'folder').map(entry => [entry.workspaceId, entry.official, entry.depth]), [
    ['ws-a', true, 0],
    ['ws-b', true, 0],
    ['ambiguous', false, 0],
    ['unassigned', false, 0],
  ])
  assert.deepEqual(visible.filter(entry => entry.kind === 'session').map(entry => [entry.sessionId, entry.workspaceId, entry.depth]), [
    ['assigned', 'ws-a', 1],
    ['ambiguous', 'ambiguous', 1],
    ['unassigned', 'unassigned', 1],
  ])
})

test('duplicate registered paths stay distinct roots and do not merge their children', () => {
  const rows = [row('a', 3_000), row('b', 2_000), row('child', 1_000)]
  const built = view({
    rows,
    workspaces: [
      { workspaceId: 'ws-a', path: '/dup', title: 'A', sessionIds: ['a'] },
      { workspaceId: 'ws-b', path: '/dup', title: 'B', sessionIds: ['b'] },
      { workspaceId: 'ws-c', path: '/dup/child', title: 'C', sessionIds: ['child'] },
    ],
    proven: true,
    groupMode: 'tree',
  })
  const visible = visibleWorkspaceBrowserRows(built, {
    expanded: new Map([['ws-a', true], ['ws-b', true], ['ws-c', true]]),
    historyLimit: new Map([['ws-a', 8], ['ws-b', 8], ['ws-c', 8]]),
  })
  assert.deepEqual(visible.filter(entry => entry.kind === 'folder').map(entry => [entry.workspaceId, entry.depth, entry.parentWorkspaceId]), [
    ['ws-a', 0, undefined],
    ['ws-c', 1, 'ws-a'],
    ['ws-b', 0, undefined],
  ], 'the duplicate path is not merged and the child attaches to the first registered spelling only')
  assert.deepEqual(visible.filter(entry => entry.kind === 'session').map(entry => [entry.sessionId, entry.depth]), [
    ['a', 1],
    ['child', 2],
    ['b', 1],
  ])
})

test('Updated is the one order in the unproven fallback and explicit Flat stays root-level', () => {
  const rows = [
    row('needs-old', 100),
    row('recent-new', 500),
    row('working-mid', 300),
  ]
  const facts = [
    question('needs-old'),
    activity('working-mid', { running: true, attention: 'none', attentionSourceState: 'known' }),
    activity('recent-new', { attention: 'none', attentionSourceState: 'known' }),
  ]
  const updated = view({ rows, activity: facts, eligibility: [live('needs-old')], proven: false, sortMode: 'updated' })
  assert.deepEqual(updated.listIds, ['recent-new', 'working-mid', 'needs-old'],
    'Updated never falls back to Activity priority when membership is unproven')
  const fallback = visibleWorkspaceBrowserRows(updated, { expanded: new Map(), historyLimit: new Map() })
  assert.deepEqual(fallback.map(entry => [entry.kind, entry.kind === 'session' ? entry.depth : undefined]), [
    ['session', 1], ['session', 1], ['session', 1],
  ], 'the non-Flat unproven fallback keeps its historical child indent')

  const flat = view({ rows, activity: facts, eligibility: [live('needs-old')], proven: false, groupMode: 'flat', sortMode: 'updated' })
  const flatRows = visibleWorkspaceBrowserRows(flat, { expanded: new Map(), historyLimit: new Map() })
  assert.deepEqual(flatRows.map(entry => [entry.kind, entry.kind === 'session' ? entry.sessionId : undefined, entry.depth]), [
    ['session', 'recent-new', 0],
    ['session', 'working-mid', 0],
    ['session', 'needs-old', 0],
  ], 'explicit Flat is root-level and keeps the shared Updated order without a baseline')

  const activityOrder = view({ rows, activity: facts, eligibility: [live('needs-old')], proven: false })
  assert.deepEqual(activityOrder.listIds, ['needs-old', 'working-mid', 'recent-new'],
    'Activity keeps its historical unproven priority order')
})
