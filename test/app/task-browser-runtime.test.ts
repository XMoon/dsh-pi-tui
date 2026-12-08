/**
 * Tests for the TaskBrowserRuntime coordinator: the split between CATALOG
 * refreshes (the only path that re-lists descendants) and RUNTIME-only
 * refreshes (reuse the cached catalog, re-project activity from the Agent
 * registry). These are the plan's runner-level repro cases (plan §6.2):
 *
 * - Case A: a continuable direct child flips running → idle while the
 *   task browser stays open — the row must turn `inactive` WITHOUT a
 *   re-listing (the core bug: store-presence activity read as execution
 *   state).
 * - Case B: an idle continuable child reactivates on followup — the row
 *   must turn `running` again.
 * - Case C: nested continuable children — rows and the badge follow the
 *   registry projection; tree order never moves.
 * - Case D: a stale catalog response must not overwrite a newer runtime
 *   state (statuses are projected at COMMIT time), and a session switch
 *   mid-flight must never commit (the key fence).
 * @module @xmoon76/dsh-pi-tui/task-browser-runtime.test
 */

import assert from 'node:assert/strict'
import test from 'node:test'
import type { SubagentDescendantListEntry } from '@deepseek-ai/dsh-subagent'
import { SessionId } from '@deepseek-ai/dsh-session'
import { TaskBrowserRuntime, type TaskBrowserRuntimeHooks, type TaskBrowserSummary } from '../../src/app/surface/task-browser-runtime.ts'
import { createTaskSource } from '../../src/app/bootstrap/task-source.ts'
import { AGENT_ROW_PREFIX, type TaskBrowserJobInput, type TaskBrowserRow } from '../../src/domain/task/browser.ts'

test('the Remote Task source keys reads by live owner generation and session', async () => {
  let id: string | undefined = 'same'
  let generation = 1
  let cleaned = false
  const reads: string[] = []
  const { taskRead } = createTaskSource({
    remoteSources: {
      task: { readDescendants: async (sessionId: string) => { reads.push(sessionId); return undefined } },
    } as never,
    subagents: undefined, jobs: undefined,
    agents: { get: () => undefined },
    currentSessionId: () => id,
    generation: () => generation,
    isCleanedUp: () => cleaned,
    currentDirectSessionId: () => undefined,
  })
  assert.ok(taskRead)
  const first = taskRead.currentKey()
  assert.ok(first)
  generation += 1
  const second = taskRead.currentKey()
  assert.ok(second)
  assert.notEqual(second, first, 'same-id owner replacement invalidates the prior read')
  assert.equal(taskRead.currentSessionId(), 'same')
  await taskRead.readTask()
  id = 'other'
  assert.notEqual(taskRead.currentKey(), second)
  assert.equal(taskRead.currentSessionId(), 'other')
  await taskRead.readTask()
  id = undefined
  assert.equal(taskRead.currentKey(), undefined)
  assert.equal(await taskRead.readTask(), undefined)
  assert.deepEqual(reads, ['same', 'other'])
  id = 'other'
  cleaned = true
  assert.equal(taskRead.currentKey(), undefined)
})

const child = (overrides: Partial<SubagentDescendantListEntry> = {}): SubagentDescendantListEntry => ({
  kind: 'child',
  id: 'child-a' as SessionId,
  label: 'research',
  mode: 'continuable' as const,
  activity: 'running',
  hasChildren: false,
  parentId: 'sess-main' as SessionId,
  depth: 1,
  ...overrides,
} as SubagentDescendantListEntry)

const job = (overrides: Partial<TaskBrowserJobInput> = {}): TaskBrowserJobInput => ({
  id: 'bash-1',
  kind: 'bash',
  label: 'pnpm build',
  status: 'running',
  startedAt: 1_000,
  ...overrides,
})

/** The activity word of one committed subagent row (undefined = no row). */
const subagentActivity = (rows: readonly TaskBrowserRow[], childId: string): string | undefined => {
  const row = rows.find(candidate =>
    candidate.kind === 'subagent' && candidate.childId === childId) as
    Extract<TaskBrowserRow, { kind: 'subagent' }> | undefined
  return row?.activity
}

const rowValue = (rows: readonly TaskBrowserRow[]): string[] => rows.map(row => row.value)

/** The status word of the first Job row (the roster projection's observable). */
const jobStatus = (rows: readonly TaskBrowserRow[]): string | undefined =>
  rows.find((row): row is Extract<TaskBrowserRow, { kind: 'job' }> => row.kind === 'job')?.status

/** A harness with a DEFERRED Task read (each catalog request gets
 * its own deferred; the test settles or rejects them in any order), a
 * mutable activity map, and commit/badge journals. */
function makeHarness(): {
  runtime: TaskBrowserRuntime
  listings(): number
  commits(): readonly TaskBrowserRow[][]
  preferreds(): readonly (string | undefined)[]
  badges(): readonly ReadonlyArray<{ id: string; label: string }>[]
  summaries(): readonly TaskBrowserSummary[]
  refreshStates(): readonly { state: 'loading' | 'ready' | 'stale'; error?: string }[]
  setKey(key: string | undefined): void
  setStatus(id: string, status: string | undefined): void
  setJobs(jobs: readonly TaskBrowserJobInput[]): void
  /** Resolve the Task read of the i-th refreshCatalog call (0-based). */
  settleListing(index: number, entries: readonly SubagentDescendantListEntry[]): void
  /** Reject the Task read of the i-th refreshCatalog call (0-based). */
  rejectListing(index: number, error: Error): void
} {
  let key: string | undefined = 'g1:sess-main'
  const statuses = new Map<string, string>()
  let jobs: TaskBrowserJobInput[] = [job()]
  let listingCount = 0
  const pendingSettles: ((entries: readonly SubagentDescendantListEntry[]) => void)[] = []
  const pendingRejects: ((error: Error) => void)[] = []
  const commits: TaskBrowserRow[][] = []
  const preferreds: (string | undefined)[] = []
  const badges: ReadonlyArray<{ id: string; label: string }>[] = []
  const refreshStates: { state: 'loading' | 'ready' | 'stale'; error?: string }[] = []
  const summaries: TaskBrowserSummary[] = []
  const runtime = new TaskBrowserRuntime({
    currentKey: () => key,
    readTask: () => {
      listingCount += 1
      return new Promise((resolve, reject) => {
        pendingSettles.push(entries => resolve({
          parentSessionId: 'sess-main',
          parentAvailable: true,
          descendants: entries,
          jobs,
        }))
        pendingRejects.push(reject)
      })
    },
    readJobs: () => jobs,
    activityOf: (id) => statuses.get(id),
    commitRows: (rows, preferred) => {
      commits.push([...rows])
      preferreds.push(preferred)
    },
    commitBadge: (running) => badges.push([...running]),
    commitSummary: (summary) => summaries.push(summary),
    commitRefreshState: (state, error) => refreshStates.push({ state, ...(error === undefined ? {} : { error }) }),
  })
  return {
    runtime,
    listings: () => listingCount,
    commits: () => commits,
    preferreds: () => preferreds,
    badges: () => badges,
    summaries: () => summaries,
    refreshStates: () => refreshStates,
    setKey: (next) => { key = next },
    setStatus: (id, status) => { if (status === undefined) statuses.delete(id); else statuses.set(id, status) },
    setJobs: (next) => { jobs = [...next] },
    settleListing: (index, entries) => { pendingSettles[index]?.(entries) },
    rejectListing: (index, error) => { pendingRejects[index]?.(error) },
  }
}

test('Case A: a running continuable child turns inactive on agent idle without re-listing', async () => {
  const h = makeHarness()
  h.setStatus('child-a', 'running')
  const listing = h.runtime.refreshCatalog()
  h.settleListing(0, [child({ activity: 'running' })])
  await listing
  assert.equal(h.listings(), 1)
  assert.equal(h.commits().length, 1)
  assert.equal(subagentActivity(h.commits()[0]!, 'child-a'), 'running')
  assert.deepEqual(h.badges()[0]!.map(entry => entry.id), ['child-a'])
  // The child's turn ends: the driver goes idle while the browser stays
  // open. A runtime-only refresh must flip the SAME row to inactive
  // WITHOUT calling listDescendants again.
  h.setStatus('child-a', 'idle')
  h.runtime.refreshRuntime()
  assert.equal(h.listings(), 1, 'a runtime refresh must never re-list')
  assert.equal(h.commits().length, 2)
  assert.equal(subagentActivity(h.commits()[1]!, 'child-a'), 'inactive')
  assert.deepEqual(h.badges()[1], [], 'an idle child must leave the badge')
})

test('Case B: a followup reactivation flips an inactive row back to running', async () => {
  const h = makeHarness()
  h.setStatus('child-a', 'idle')
  const listing = h.runtime.refreshCatalog()
  h.settleListing(0, [child({ activity: 'running' })])
  await listing
  assert.equal(subagentActivity(h.commits()[0]!, 'child-a'), 'inactive', 'store presence never means running')
  // The user sends a followup to the continuable child: the driver
  // reactivates, and the runtime-only refresh flips the row back.
  h.setStatus('child-a', 'running')
  h.runtime.refreshRuntime()
  assert.equal(h.listings(), 1, 'no re-listing on a runtime flip')
  assert.equal(subagentActivity(h.commits()[1]!, 'child-a'), 'running')
  assert.deepEqual(h.badges()[1]!.map(entry => entry.id), ['child-a'])
})

test('Case C: nested children project independently and the tree order never moves', async () => {
  const h = makeHarness()
  h.setJobs([])
  // main └─ A (continuable) └─ B (continuable): B runs, A idles.
  h.setStatus('A', 'idle')
  h.setStatus('B', 'running')
  const catalog = [
    child({ id: 'A' as SessionId, activity: 'running', hasChildren: true, depth: 1 }),
    child({ id: 'B' as SessionId, activity: 'running', hasChildren: false, parentId: 'A' as SessionId, depth: 2 }),
  ]
  const listing = h.runtime.refreshCatalog()
  h.settleListing(0, catalog)
  await listing
  assert.deepEqual(rowValue(h.commits()[0]!), [`${AGENT_ROW_PREFIX}A`, `${AGENT_ROW_PREFIX}B`])
  assert.equal(subagentActivity(h.commits()[0]!, 'A'), 'inactive')
  assert.equal(subagentActivity(h.commits()[0]!, 'B'), 'running')
  assert.deepEqual(h.badges()[0]!.map(entry => entry.id), ['B'], 'only the running descendant arms the badge')
  // B's turn ends: the runtime-only refresh flips it, and the TREE ORDER
  // never moves (the row values are byte-identical).
  h.setStatus('B', 'idle')
  h.runtime.refreshRuntime()
  assert.deepEqual(rowValue(h.commits()[1]!), [`${AGENT_ROW_PREFIX}A`, `${AGENT_ROW_PREFIX}B`])
  assert.equal(subagentActivity(h.commits()[1]!, 'B'), 'inactive')
  assert.deepEqual(h.badges()[1], [], 'the badge count drops with the driver')
})

test('Case D: a stale catalog response cannot overwrite a newer runtime state', async () => {
  const h = makeHarness()
  // T0: the listing starts while the driver is already idle (the flip
  // landed while the async listing was in flight).
  h.setStatus('child-a', 'idle')
  const listing = h.runtime.refreshCatalog()
  // T3: the OLD listing returns with its stale store-presence `running` —
  // the commit must re-project from the registry and show inactive.
  h.settleListing(0, [child({ activity: 'running' })])
  await listing
  assert.equal(h.commits().length, 1)
  assert.equal(subagentActivity(h.commits()[0]!, 'child-a'), 'inactive', 'the commit reads the registry, not the response')
  assert.deepEqual(h.badges()[0], [])
})

test('Case D2: a session switch mid-listing never commits the old catalog', async () => {
  const h = makeHarness()
  h.setStatus('child-a', 'running')
  const listing = h.runtime.refreshCatalog()
  // The user switches sessions while the listing is in flight.
  h.setKey('g2:sess-other')
  h.settleListing(0, [child({ activity: 'running' })])
  await listing
  assert.equal(h.commits().length, 0, 'the fenced listing must not commit')
  assert.equal(h.badges().length, 0)
  assert.equal(h.runtime.has('child-a'), false, 'nothing may be cached from the old root')
})

test('the membership gate admits only cached descendants', async () => {
  const h = makeHarness()
  const listing = h.runtime.refreshCatalog()
  h.settleListing(0, [
    child({ id: 'child-a' as SessionId, activity: 'running', depth: 1 }),
    child({ id: 'child-b' as SessionId, activity: 'running', parentId: 'child-a' as SessionId, depth: 2 }),
  ])
  await listing
  assert.equal(h.runtime.has('child-a'), true)
  assert.equal(h.runtime.has('child-b'), true)
  assert.equal(h.runtime.has('sess-main'), false, 'the main session is never a descendant')
  assert.equal(h.runtime.has('child-ghost'), false)
})

test('reset() drops the cached catalog and the committed rows', async () => {
  const h = makeHarness()
  const listing = h.runtime.refreshCatalog()
  h.settleListing(0, [child({ activity: 'running' })])
  await listing
  assert.equal(h.runtime.has('child-a'), true)
  h.runtime.reset()
  assert.equal(h.runtime.has('child-a'), false)
  assert.deepEqual(h.runtime.rows(), [])
})

test('a disposed surface drops a delayed task catalog result', async () => {
  const h = makeHarness()
  const listing = h.runtime.refreshCatalog()
  h.setKey(undefined)
  h.settleListing(0, [child({ activity: 'running' })])
  await listing
  assert.equal(h.commits().length, 0, 'a late task result must not repaint after the surface key is gone')
  assert.equal(h.badges().length, 0)
  assert.equal(h.summaries().length, 0)
})

test('no live session: neither refresh lists nor commits', async () => {
  const h = makeHarness()
  h.setKey(undefined)
  await h.runtime.refreshCatalog()
  assert.equal(h.listings(), 0, 'no listing without a live root')
  h.runtime.refreshRuntime()
  assert.equal(h.commits().length, 0, 'no commit without a live root')
})

test('every commit re-reads the CURRENT jobs snapshot: a RETAINED terminal record stays', async () => {
  const h = makeHarness()
  h.setStatus('child-a', 'running')
  const listing = h.runtime.refreshCatalog()
  h.settleListing(0, [child({ activity: 'running' })])
  await listing
  assert.deepEqual(rowValue(h.commits()[0]!), [`${AGENT_ROW_PREFIX}child-a`, 'job:bash-1'])
  // The job SETTLES while the browser stays open and the registry RETAINS
  // the terminal record (a handed-out background job): the NEXT commit
  // re-reads the jobs snapshot (the runner's jobs.events.subscribe →
  // refreshAgents) and keeps the row. Settlement is NOT removal (DSH
  // 0.1.7 JobRegistry keeps settled records listed until an owner
  // removes/disposes them).
  h.setJobs([job({ status: 'completed', finishedAt: 2_000 })])
  h.runtime.refreshRuntime()
  const rows = h.commits()[1]!
  assert.deepEqual(rowValue(rows), [`${AGENT_ROW_PREFIX}child-a`, 'job:bash-1'],
    'a retained terminal record must stay in the tracked rows')
  const settledRow = rows.find(row => row.kind === 'job') as Extract<TaskBrowserRow, { kind: 'job' }>
  assert.equal(settledRow.status, 'completed')
  const summary = h.summaries()[1]!
  assert.equal(summary.runningJobs, 0, 'a terminal record is not running')
  assert.equal(summary.totalJobs, 1, 'the tracked roster still counts it')
})

test('registry removal removes the Job row on the next runtime commit', async () => {
  const h = makeHarness()
  h.setStatus('child-a', 'running')
  const listing = h.runtime.refreshCatalog()
  h.settleListing(0, [child({ activity: 'running' })])
  await listing
  assert.deepEqual(rowValue(h.commits()[0]!), [`${AGENT_ROW_PREFIX}child-a`, 'job:bash-1'])
  // This is the shape DSH uses for a provisional foreground shell record
  // after its direct result is collected, but the runtime itself only
  // knows that the authoritative registry removed the row — membership
  // follows the registry; the TUI never guesses provenance and never
  // keeps a tombstone.
  h.setJobs([])
  h.runtime.refreshRuntime()
  assert.deepEqual(rowValue(h.commits()[1]!), [`${AGENT_ROW_PREFIX}child-a`],
    'an authoritative registry removal must remove the row')
  assert.equal(h.summaries()[1]!.totalJobs, 0,
    'the tracked roster follows the registry, never a lifetime total')
})

test('the preferred cursor is the first running subagent, else the first active job', async () => {
  const h = makeHarness()
  h.setStatus('child-a', 'running')
  h.setStatus('child-b', 'idle')
  const listing = h.runtime.refreshCatalog()
  h.settleListing(0, [
    child({ id: 'child-a' as SessionId, activity: 'running', depth: 1 }),
    child({ id: 'child-b' as SessionId, activity: 'running', parentId: 'child-a' as SessionId, depth: 2 }),
  ])
  await listing
  assert.equal(h.preferreds()[0], `${AGENT_ROW_PREFIX}child-a`, 'the first running subagent in tree order')
  // Everything idle: the first active job wins.
  h.setStatus('child-a', 'idle')
  h.runtime.refreshRuntime()
  assert.equal(h.preferreds()[1], 'job:bash-1')
  // Everything idle and no jobs: no preferred cursor.
  h.setJobs([])
  h.runtime.refreshRuntime()
  assert.equal(h.preferreds()[2], undefined)
})

test('Case D3: overlapping catalog refreshes commit in REQUEST order (epoch supersede)', async () => {
  // `refreshCatalog()` stays overlap-correct for ANY direct/future caller: the
  // NEWER request must stay authoritative even when its listing settles FIRST
  // and the older one settles later (review round 1, P1) — an older response
  // must never overwrite newer membership/tree state. The production surface no
  // longer creates this overlap itself (its catalog gate is single-flight), so
  // this locks the runtime contract, not a production trigger.
  const h = makeHarness()
  h.setStatus('child-new', 'running')
  const initial = h.runtime.refreshCatalog()
  const openRefresh = h.runtime.refreshCatalog()
  // The OPEN refresh (request 2) settles first with the NEWER
  // membership: child-new exists.
  h.settleListing(1, [child({ id: 'child-new' as SessionId, activity: 'running', depth: 1 })])
  await openRefresh
  assert.equal(h.commits().length, 1)
  assert.equal(h.runtime.has('child-new'), true)
  assert.deepEqual(rowValue(h.commits()[0]!), [`${AGENT_ROW_PREFIX}child-new`, 'job:bash-1'])
  // The INITIAL refresh (older request) settles LAST with a STALE
  // membership that never saw child-new: it must neither commit nor
  // overwrite the cache (without the epoch, the stale response would
  // drop the child from the open browser and gate out its agent/status).
  h.settleListing(0, [child({ id: 'child-old' as SessionId, activity: 'running', depth: 1 })])
  await initial
  assert.equal(h.commits().length, 1, 'the superseded listing must not commit')
  assert.equal(h.runtime.has('child-new'), true, 'the cache must keep the newer membership')
  assert.equal(h.runtime.has('child-old'), false, 'the stale membership must never land')
  // PR review P1 race: the superseded request must not strand the browser
  // in loading — the LATEST-started request owns the token and must end it.
  const states = h.refreshStates()
  assert.equal(states[states.length - 1]!.state, 'ready',
    'the final refresh state must be ready, never stuck in loading')
  assert.ok(states.filter(state => state.state === 'ready').length >= 1,
    'exactly the token-owning request sends ready')
})

test('Case D4: a FAILED newer request must not invalidate a valid older response', async () => {
  // "Latest successfully committed wins", never "latest requested wins"
  // (PR review P2): a newer listing that REJECTS (e.g. a persistence
  // read failure on open) must not discard an older in-flight request
  // whose response is valid — the badge/browser would otherwise stay
  // empty/stale until the next catalog event.
  const h = makeHarness()
  h.setStatus('child-a', 'running')
  const older = h.runtime.refreshCatalog()
  const newer = h.runtime.refreshCatalog()
  // The newer (open-browser) listing fails first.
  h.rejectListing(1, new Error('persistence read failed'))
  await assert.rejects(newer)
  // The older listing still succeeds with a valid catalog: it must
  // commit (its epoch is not below the committed fence).
  h.settleListing(0, [child({ activity: 'running' })])
  await older
  assert.equal(h.commits().length, 1, 'the older success must still commit after a newer failure')
  assert.equal(h.runtime.has('child-a'), true)
  assert.deepEqual(h.badges()[0]!.map(entry => entry.id), ['child-a'])
})

test('a failure never advances the committed fence for LATER requests', async () => {
  const h = makeHarness()
  h.setStatus('child-a', 'running')
  const first = h.runtime.refreshCatalog()
  const failing = h.runtime.refreshCatalog()
  h.rejectListing(1, new Error('boom'))
  await assert.rejects(failing)
  // The first request commits (committed fence = its epoch).
  h.settleListing(0, [child({ activity: 'running' })])
  await first
  assert.equal(h.runtime.has('child-a'), true)
  // A LATER request after the failure still commits normally.
  const later = h.runtime.refreshCatalog()
  h.settleListing(2, [child({ id: 'child-later' as SessionId, activity: 'running', depth: 1 })])
  await later
  assert.equal(h.runtime.has('child-later'), true)
  assert.equal(h.commits().length, 2)
})

test('reset() also supersedes a listing still in flight', async () => {
  const h = makeHarness()
  const listing = h.runtime.refreshCatalog()
  h.runtime.reset()
  h.settleListing(0, [child({ activity: 'running' })])
  await listing
  assert.equal(h.commits().length, 0, 'a post-reset listing must not commit')
  assert.equal(h.runtime.has('child-a'), false)
})

test('the open-browser FIRST FRAME reuses the cached catalog and survives a failed fresh listing (PR review P3)', async () => {
  // The runner seeds the first frame with refreshRuntime() (the cached
  // catalog + current jobs + registry statuses — synchronous, no
  // persistence) BEFORE the async membership refresh starts. The seeded
  // frame must match the badge, and a FAILED fresh listing must never
  // leave the panel contradicting the badge (both keep the cached
  // membership).
  const h = makeHarness()
  h.setStatus('child-a', 'running')
  const listing = h.runtime.refreshCatalog()
  h.settleListing(0, [child({ activity: 'running' })])
  await listing
  assert.equal(h.runtime.has('child-a'), true)
  // Simulate the open: seed the first frame from the cache.
  h.runtime.refreshRuntime()
  const seed = h.runtime.rows()
  assert.deepEqual(rowValue(seed), [`${AGENT_ROW_PREFIX}child-a`, 'job:bash-1'],
    'the first frame must carry the cached subagent, not a jobs-only flash')
  assert.equal(subagentActivity(seed, 'child-a'), 'running')
  // The fresh listing the open triggers FAILS: the seeded frame (and the
  // badge) must stay intact — no commit, cache untouched.
  const fresh = h.runtime.refreshCatalog()
  h.rejectListing(1, new Error('persistence read failed'))
  await assert.rejects(fresh)
  assert.equal(h.commits().length, 2, 'the failed listing must not commit')
  assert.equal(h.runtime.has('child-a'), true, 'the cache keeps the child after the failure')
  assert.deepEqual(rowValue(h.runtime.rows()), [`${AGENT_ROW_PREFIX}child-a`, 'job:bash-1'])
  assert.deepEqual(h.badges()[0]!.map(entry => entry.id), ['child-a'])
})

// ── production wiring lock (review round 1, P2) ───────────────────────────
// The coordinator tests alone would pass even if the runner never wired
// `agent/status` (or wired it to the catalog refresh). The runner cannot
// be booted headlessly, so the WIRING ITSELF is locked by a source audit
// (the rules.test.ts precedent): the listener must exist, must be
// membership-gated, must route to the RUNTIME-only refresh (never a
// re-listing), and a session bump must close the open browser and reset
// the coordinator.

import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { compositionSource } from '../support/composition-surface.ts'

const indexSource = compositionSource()
// A4-6: the Task Browser / Job viewer / Workflow-action wiring moved into the
// surface owner, so these locks are re-anchored to the new owner (the runner
// keeps only the narrow injected capability + the runner-side event routing).
// A5b-1: the synchronous session-generation bump moved into the
// session-presentation owner, so the bump lock follows the authority there.
const presentationSource = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'src', 'app', 'surface', 'session-presentation.ts'),
  'utf8',
)
const surfaceSource = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'src', 'app', 'surface', 'runtime.ts'),
  'utf8',
)
// TS3 §34/§36: the Task Center + Job viewer state machine and the presentation
// event routing moved on again, into their own surface owners.
const taskSource = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'src', 'app', 'surface', 'task-runtime.ts'),
  'utf8',
)
const routingSource = readFileSync(
  join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'src', 'app', 'surface', 'event-routing.ts'),
  'utf8',
)

test('the runner wires agent/status to the membership-gated RUNTIME-only refresh', () => {
  // A4-7: the routing decision is surface-owned; the runner registers a thin
  // delegation.
  assert.ok(indexSource.includes("ctx.on('agent/status', ({ agent, status }) => surface.routeAgentStatus(agent.id, status))"),
    'the runner must register the agent/status listener')
  const routing = routingSource.slice(
    routingSource.indexOf('const routeAgentStatus = '),
    routingSource.indexOf('const routeProviderRefresh = '),
  )
  assert.ok(routing.includes('if (!options.hasTaskChild(agentId)) return'),
    'the listener must be membership-gated (main-agent flips must never repaint)')
  // The handler must route to the runtime-only refresh — a re-listing
  // here would defeat the whole split (and the membership gate).
  assert.ok(routing.includes('refreshAgentRuntimeOnly()'),
    'agent/status must refresh RUNTIME only, never refreshAgents()')
  assert.ok(!routing.includes('refreshAgents()'),
    'agent/status must never trigger a catalog re-listing')
  // The MAIN agent's transitions route to the completion-notification
  // controller (the settled boundary) BEFORE the child membership gate —
  // children still never repaint and never notify. The controller is
  // surface-owned, so the routing feeds it through the surface entry.
  assert.ok(routing.includes('options.feedCompletionStatus(agentId, status)'),
    'the main agent\'s status must feed the completion controller')
  // The surface-side runtime-only refresh must never re-list.
  const runtimeOnly = taskSource.slice(
    taskSource.indexOf('refreshAgentRuntimeOnly = ()'),
    taskSource.indexOf('refreshAgentRuntimeOnly = ()') + 500,
  )
  assert.ok(runtimeOnly.includes('taskRuntime!.refreshRuntime()'),
    'the surface runtime-only refresh must re-project the cached catalog')
  assert.ok(!runtimeOnly.includes('refreshCatalog'),
    'the surface runtime-only refresh must never re-list descendants')
})

test('a session switch closes the open task browser, CLEARS the badge synchronously and resets the runtime coordinator', () => {
  // The session bump delegates its synchronous Task Center reset to the surface
  // owner (`surface.resetTasks`, A4-6); the invariant spans the runner seam and
  // the surface implementation.
  const bumpStart = presentationSource.indexOf('const resetForGeneration')
  const bumpEnd = presentationSource.indexOf('const initLiveSession')
  assert.ok(bumpStart >= 0, 'the session-generation bump must exist in the session-presentation owner')
  assert.ok(bumpEnd > bumpStart, 'the bump slice must end at the next owner declaration')
  const bump = presentationSource.slice(bumpStart, bumpEnd)
  assert.ok(bump.includes('surface.resetTasks()'), 'the session bump must reset the surface-owned Task Center')
  const reset = taskSource.slice(taskSource.indexOf('resetTasks() {'))
  assert.ok(reset.includes('const browserHandle = activeTaskBrowser'), 'the session bump must capture the open browser')
  assert.ok(reset.includes('browserHandle?.close()'), 'the session bump must close the open browser')
  assert.ok(reset.includes('taskRuntime?.reset()'), 'the session bump must drop the cached catalog')
  // PR review P2: the OLD session's running badge must not hang on the
  // footer until the new session's async listing lands (a failed listing
  // must never leave a stale badge either) — the bump clears it
  // SYNCHRONOUSLY.
  assert.ok(reset.includes('setAgents([])'), 'the session bump must clear the badge synchronously')
  assert.ok(reset.includes('taskBrowserRows = []'), 'the session bump must clear the row identity source')
  assert.ok(reset.includes('activeTaskBrowserToken = undefined'), 'the session bump must invalidate delayed browser actions')
})

test('openTasksBrowser seeds the FIRST FRAME from the cached runtime and gates interrupt execution with the SAME predicate (PR review P3)', () => {
  const open = taskSource.slice(
    taskSource.indexOf('const openTasksBrowser = ('),
    taskSource.indexOf('const handleWorkflowAction'),
  )
  // The first frame must be seeded from the coordinator's CURRENT state
  // (cached catalog + current jobs + registry statuses), never a
  // jobs-only flash that could contradict the badge until the async
  // listing lands — or after it fails.
  assert.ok(open.includes('runtime.refreshRuntime()'),
    'the open must seed the first frame from the cached runtime')
  const seedStart = open.indexOf('const runtime = taskRuntime')
  const seedBlock = open.slice(seedStart, seedStart + 220)
  assert.ok(seedBlock.includes('buildTaskRows(jobSnapshots, [])'),
    'the jobs-only fallback must apply only without the runtime')
  // The interrupt EXECUTION gate must be the SAME predicate as the
  // panel's advertisement gate — a panel change can never release an
  // idle/one-shot interrupt.
  assert.ok(open.includes('!isSubagentRowInterruptible(row)'),
    'the interrupt execution gate must use isSubagentRowInterruptible')
  assert.ok(!open.replace(/\/\/.*$/gm, '').includes("row.mode !== 'continuable'"),
    'the interrupt execution gate must not drift back to a mode-only check')
})

test('Task Center dispatch re-validates session, driver and job state at confirm time (PR review P1)', () => {
  const marker = 'const stopRow = (value: string): void => {'
  const start = taskSource.indexOf(marker)
  const handler = taskSource.slice(start, start + 4000)
  // The STALE-CONFIRM fence must compare against values captured when the
  // browser OPENED, never against values captured at dispatch — a
  // dispatch-time capture can never differ from the current state, so the
  // real protection is binding the intent to the opening surface.
  assert.ok(handler.includes('!source.subjectMatches(browserSubject)'),
    'the dispatch must compare the CURRENT ownership subject against the OPEN-time capture')
  assert.ok(handler.includes('activeTaskBrowserToken !== actionBrowserToken'),
    'a delayed result must not notify after the browser surface has been replaced or closed')
  const openMarker = 'const openTasksBrowser = ('
  const openHead = taskSource.slice(taskSource.indexOf(openMarker), taskSource.indexOf(openMarker) + 2400)
  assert.ok(openHead.includes('const browserSubject = source.captureSubject()'),
    'the browser must capture the ownership subject (owner + generation) at open')
  assert.ok(openHead.includes('const browserSessionId = source.sessionId()'),
    'the browser must capture the live session id at open')
  assert.ok(openHead.includes('const browserToken = {}'),
    'the browser must capture a surface token for delayed action results')
  assert.ok(!handler.includes('actionGeneration'),
    'the dispatch must not re-capture the generation at dispatch time')
  // A subagent stop re-reads the LIVE driver before firing the interrupt
  // through the SELECTED Task read source (Direct: the Agent registry; Remote:
  // the official Session list).
  assert.ok(handler.includes("source.taskRead?.activityOf(row.childId) !== 'running'"),
    'the dispatch must re-check the live registry driver at confirm time')
  // A job stop re-checks the CURRENT projection row (the Task row identity
  // authority) and dispatches the semantic stop seam — never a
  // backend-specific registry get/kill from the neutral surface.
  assert.ok(handler.includes('!isActiveJobStatus(row.status)'),
    'a settled job row must not be stoppable at confirm time')
  assert.ok(handler.includes('jobObservation.stop(browserSessionId, row.jobId)'),
    'the dispatch must use the semantic JobObservationPort stop seam')
  // The semantic SubagentPort seam stays in the runner (the surface calls the
  // injected operation); the surface must never reach for ctx.subagents.
  assert.ok(indexSource.includes('backend.subagent.interrupt'),
    'a subagent stop must use the semantic SubagentPort seam in the runner')
  assert.ok(handler.includes('source.interruptSubagent('),
    'the surface must stop a child through the injected writer-admitted operation')
  assert.ok(!handler.includes('service.interrupt('),
    'a subagent stop must not call ctx.subagents directly')
})

test('the modal Quick promotion/restore tail is retired (Phase 3B/B4-B)', () => {
  const marker = 'const openTasksBrowser = ('
  const open = taskSource.slice(taskSource.indexOf(marker), taskSource.indexOf('const handleWorkflowAction'))
  assert.ok(!open.includes("openTasksBrowser('quick'"),
    'no production path may reopen the retired quick modal')
  assert.ok(!open.includes('quickTaskState'),
    'the Quick→Full→Quick state carrier is retired with the modal')
})

test('the Task Center surface never calls the consuming jobs read API (review round)', () => {
  const marker = 'const openTasksBrowser = ('
  const open = taskSource.slice(taskSource.indexOf(marker), taskSource.indexOf('const handleWorkflowAction'))
  assert.ok(!open.includes('jobs.read('),
    'the browser must never consume the model-owned job output cursor')
  assert.ok(open.includes('jobObservation.stop(browserSessionId, row.jobId)'),
    'Job Stop must use the semantic JobObservationPort seam on the surface session id')
})

test('Case E: an old session listing rejecting never marks the NEW session browser stale (PR review P1)', async () => {
  const h = makeHarness()
  // Session A starts a catalog refresh (pending listing).
  const aListing = h.runtime.refreshCatalog()
  assert.ok(h.refreshStates().some(state => state.state === 'loading'),
    'the request itself surfaces loading under session A')
  // The session switches to B before A's listing settles.
  h.setKey('g2:sess-b')
  h.setStatus('child-a', 'running')
  h.runtime.refreshRuntime() // B's browser seeds its first frame
  // A's listing rejects AFTER B owns the surface.
  const failure = new Error('session A listing boom')
  h.rejectListing(0, failure)
  await assert.rejects(aListing, failure)
  // The fenced coordinator commits NO stale/ready state after the switch:
  // loading was the only A-owned transition, and B's seed must NOT have
  // been followed by a stale marker.
  const afterSwitch = h.refreshStates()
  assert.ok(!afterSwitch.some(state => state.state === 'stale'),
    `the new session must never see the old listing's failure:\n${JSON.stringify(afterSwitch)}`)
})

test('Case E2: the SAME session listing failure still surfaces stale (the fenced path works)', async () => {
  const h = makeHarness()
  const listing = h.runtime.refreshCatalog()
  h.rejectListing(0, new Error('same-session boom'))
  await assert.rejects(listing, /same-session boom/)
  assert.ok(h.refreshStates().some(state => state.state === 'stale' && state.error === 'same-session boom'),
    'a same-session failure must surface the stale notice')
})

test('the surface never sets refresh state outside the runtime fence (PR review P1)', () => {
  const marker = 'const openTasksBrowser = ('
  const open = taskSource.slice(taskSource.indexOf(marker), taskSource.indexOf('const handleWorkflowAction'))
  // The open-browser body is the ONLY owner of the panel: an unfenced
  // onError calling activeTaskBrowser.setRefreshState would let a stale
  // session's failure mark a NEW session's browser — the fence must be
  // consulted for every loading/ready/stale commit.
  assert.ok(!open.includes("onError: (error) => activeTaskBrowser?.setRefreshState?."),
    'no unfenced setRefreshState may exist in the surface')
  assert.ok(open.includes("commitRefreshState"),
    'a fenced commitRefreshState binding must exist for the coordinator')
})

test('viewport exposure drives acknowledgement continuously, never whole-projection (PR review P1/P2)', () => {
  const marker = 'const openTasksBrowser = ('
  const open = taskSource.slice(taskSource.indexOf(marker), taskSource.indexOf('const handleWorkflowAction'))
  // The surface wires the panel's first-time-viewport callback into the
  // coordinator's acknowledge — not a one-shot whole-projection read.
  assert.ok(open.includes('onViewportExpose: ids =>') && open.includes('runtime?.acknowledge(ids)'),
    'the panel viewport-expose signal must drive the coordinator acknowledge')
  assert.ok(!open.replace(/\/\/.*$/gm, '').includes('handle.viewportItems?.()'),
    'no one-shot viewport ack may remain (the callback covers the first frame too)')
})

test('Case F: a cross-session overlap cannot strand the NEW session in loading (PR review P1)', async () => {
  const h = makeHarness()
  // Session A starts a catalog refresh; it stays pending.
  const aListing = h.runtime.refreshCatalog()
  // Session B takes over and its OWN refresh succeeds fully.
  h.setKey('g2:sess-b')
  h.setStatus('child-b', 'running')
  const bListing = h.runtime.refreshCatalog()
  h.settleListing(1, [child({ id: 'child-b' as SessionId, activity: 'running', depth: 1 })])
  await bListing
  const states = h.refreshStates()
  assert.equal(states[states.length - 1]!.state, 'ready',
    'session B must reach ready — session A must not hold its loading hostage')
  // A settles LATE: state-silent (cross-session), and B stays ready.
  h.settleListing(0, [child({ id: 'child-old' as SessionId, activity: 'running', depth: 1 })])
  await aListing
  assert.equal(h.runtime.has('child-b'), true, 'B keeps its membership')
  assert.equal(h.runtime.has('child-old'), false, 'A never lands on B')
  assert.equal(h.refreshStates()[h.refreshStates().length - 1]!.state, 'ready',
    'A settling late must not move B off ready (never a stuck loading)')
})

// ---------------------------------------------------------------------------
// PR2: the generic dataset scope (plan §16.6)
// ---------------------------------------------------------------------------

test('scope: a subagents scope commits EXACTLY the scope child ids, jobs excluded', async () => {
  const h = makeHarness()
  h.setJobs([])
  const listing = h.runtime.refreshCatalog()
  h.settleListing(0, [
    child({ id: 'child-1' as SessionId, label: 'phase-a-1', mode: 'one-shot', depth: 1 }),
    child({ id: 'child-2' as SessionId, label: 'phase-a-2', mode: 'one-shot', depth: 1 }),
    child({ id: 'child-3' as SessionId, label: 'phase-b', mode: 'one-shot', depth: 1 }),
    child({ id: 'child-x' as SessionId, label: 'unrelated', mode: 'one-shot', depth: 1 }),
  ])
  await listing
  h.setJobs([job({ id: 'job-y', label: 'unrelated job' })])
  h.runtime.setScope({ kind: 'subagents', childIds: ['child-1', 'child-2'] })
  const rows = h.commits().at(-1)!
  assert.deepEqual(rowValue(rows), ['agent:child-1', 'agent:child-2'],
    `the scoped browser must show exactly the scope child ids:\n${JSON.stringify(rows)}`)
  assert.ok(!rows.some(row => row.kind === 'job'), 'jobs must never leak into a subagents scope')
})

// IDENTITY GUARD (not producer evidence): today's official producers never make
// one id both a Workflow member and a Task Browser external catalog row (the
// Workflow runtime uses caller delivery, which writes no catalog row), but a
// scope whose ids match a NON-JOB row must never drop that row silently.
test('scope: a non-job row named by the scope stays visible (identity guard, RFL-008)', async () => {
  const h = makeHarness()
  h.setJobs([])
  const listing = h.runtime.refreshCatalog()
  h.settleListing(0, [
    child({ id: 'child-local' as SessionId, label: 'local work', mode: 'continuable', depth: 1 }),
    // The official catalog v2 external execution: a direct child IDENTITY with
    // no local Session. The Workflow runtime can name it as a member, so the
    // scope MUST keep it (identity, not row kind).
    child({ id: 'child-external' as SessionId, label: 'external work', mode: 'external', depth: 1 }),
  ])
  await listing
  h.setJobs([job({ id: 'job-y', label: 'unrelated job' })])
  h.runtime.setScope({ kind: 'subagents', childIds: ['child-external'] })
  const rows = h.commits().at(-1)!
  assert.deepEqual(rowValue(rows), ['agent:child-external'],
    `a scope that names the external child keeps its row:\n${JSON.stringify(rows)}`)
  const external = rows.find(row => row.kind === 'external')
  assert.ok(external !== undefined, 'the external row kind is preserved inside the scope')
  assert.equal(external.mode, 'external', 'the durable external classification survives the scope')
  assert.equal(external.hasChildren, false, 'an external execution has no local child tree')
  // The open/stop NEGATIVES are panel/selection facts and are asserted on the
  // real surface in `test/app/task-center-external-leaf.test.ts`.
  assert.ok(!rows.some(row => row.kind === 'job'), 'jobs must never leak into a subagents scope')
})

test('scope: a live refresh keeps the scope (never a global leak)', async () => {
  const h = makeHarness()
  h.setJobs([])
  const listing = h.runtime.refreshCatalog()
  h.settleListing(0, [
    child({ id: 'child-1' as SessionId, label: 'a', mode: 'one-shot', depth: 1 }),
    child({ id: 'child-2' as SessionId, label: 'b', mode: 'one-shot', depth: 1 }),
    child({ id: 'child-3' as SessionId, label: 'c', mode: 'one-shot', depth: 1 }),
  ])
  await listing
  h.runtime.setScope({ kind: 'subagents', childIds: ['child-1', 'child-2'] })
  // A runtime refresh (agent/status) and a CATALOG refresh (new global
  // child arrives) must both commit through the scope.
  h.setStatus('child-1', 'running')
  h.runtime.refreshRuntime()
  assert.deepEqual(rowValue(h.commits().at(-1)!), ['agent:child-1', 'agent:child-2'],
    'a runtime refresh must keep the scope')
  const refreshListing = h.runtime.refreshCatalog()
  h.settleListing(1, [
    child({ id: 'child-1' as SessionId, label: 'a', mode: 'one-shot', depth: 1 }),
    child({ id: 'child-2' as SessionId, label: 'b', mode: 'one-shot', depth: 1 }),
    child({ id: 'child-3' as SessionId, label: 'c', mode: 'one-shot', depth: 1 }),
    child({ id: 'child-4' as SessionId, label: 'new-global', mode: 'one-shot', depth: 1 }),
  ])
  await refreshListing
  assert.deepEqual(rowValue(h.commits().at(-1)!), ['agent:child-1', 'agent:child-2'],
    'a catalog refresh must keep the scope (the new global child must not leak)')
})

test('scope: resetting to all restores the global dataset', async () => {
  const h = makeHarness()
  h.setJobs([])
  const listing = h.runtime.refreshCatalog()
  h.settleListing(0, [
    child({ id: 'child-1' as SessionId, label: 'a', mode: 'one-shot', depth: 1 }),
    child({ id: 'child-2' as SessionId, label: 'b', mode: 'one-shot', depth: 1 }),
  ])
  await listing
  h.runtime.setScope({ kind: 'subagents', childIds: ['child-1'] })
  assert.deepEqual(rowValue(h.commits().at(-1)!), ['agent:child-1'])
  // The close path (the runner) resets to all: the next ordinary Task
  // Center sees the global dataset again.
  h.runtime.setScope({ kind: 'all' })
  assert.deepEqual(rowValue(h.commits().at(-1)!), ['agent:child-1', 'agent:child-2'],
    'the global dataset must be restored after the scope reset')
})

test('scope: reset() (session switch) clears the scope with the catalog', async () => {
  const h = makeHarness()
  h.setJobs([])
  const listing = h.runtime.refreshCatalog()
  h.settleListing(0, [
    child({ id: 'child-1' as SessionId, label: 'a', mode: 'one-shot', depth: 1 }),
    child({ id: 'child-2' as SessionId, label: 'b', mode: 'one-shot', depth: 1 }),
  ])
  await listing
  h.runtime.setScope({ kind: 'subagents', childIds: ['child-1'] })
  h.runtime.reset()
  h.setKey('g2:sess-b')
  const secondListing = h.runtime.refreshCatalog()
  h.settleListing(1, [
    child({ id: 'child-1' as SessionId, label: 'a', mode: 'one-shot', depth: 1 }),
    child({ id: 'child-2' as SessionId, label: 'b', mode: 'one-shot', depth: 1 }),
  ])
  await secondListing
  assert.deepEqual(rowValue(h.commits().at(-1)!), ['agent:child-1', 'agent:child-2'],
    'a switched-in session must start from the global dataset')
})

// ---------------------------------------------------------------------------
// PR2 review round 1: runner-level wiring regressions
// ---------------------------------------------------------------------------

test('review: the surface wires onWorkflowAction through the single authority resolver', () => {
  // A4-6: the workflow action handler moved into the surface owner (it reads
  // the browser row-identity source); the mount options wire it as the app's
  // `onWorkflowAction` sink.
  assert.ok(surfaceSource.includes('onWorkflowAction: action => task.handleWorkflowAction(action)'),
    'the surface mount options must wire the workflow action sink to the single authority resolver')
  const marker = 'const handleWorkflowAction = (action: WorkflowAction): void => {'
  const start = taskSource.indexOf(marker)
  assert.ok(start >= 0, 'the surface must define handleWorkflowAction')
  const handler = taskSource.slice(start, start + 3000)
  // The authority conditions live in ONE resolver — never copied in the surface.
  assert.ok(handler.includes('workflowMemberViewerTarget('),
    'the member open path must use the single authority resolver')
  assert.ok(!handler.replace(/\/\/.*$/gm, '').includes("row.depth !== 1"),
    'the surface must not re-implement the authority conditions')
  assert.ok(handler.includes("openTasksBrowser('full', { kind: 'subagents', childIds: action.childIds }"),
    'the scoped-agent actions must open the existing Task Browser with the exact child-id scope')
})

test('review: every task-browser close path resets the dataset scope', () => {
  const marker = 'const openTasksBrowser = ('
  const open = taskSource.slice(taskSource.indexOf(marker), taskSource.indexOf('const handleWorkflowAction'))
  // Both close paths (row selection and Esc) must reset the scope so the
  // next ordinary Task Center sees the global dataset (plan §10.8).
  const selectBlock = open.slice(open.indexOf('(value) => {'), open.indexOf('},', open.indexOf('(value) => {')) + 3)
  assert.ok(selectBlock.includes('resetTaskBrowserScope()'),
    'the selection close path must reset the dataset scope')
  assert.ok(selectBlock.includes('activeTaskBrowserToken = undefined'),
    'the selection close path must invalidate delayed actions')
  const cancelMarker = '() => {'
  const cancelBlock = open.slice(open.indexOf(cancelMarker), open.indexOf('},', open.indexOf(cancelMarker)) + 3)
  assert.ok(cancelBlock.includes('resetTaskBrowserScope()'),
    'the Esc close path must reset the dataset scope')
  assert.ok(cancelBlock.includes('activeTaskBrowserToken = undefined'),
    'the Esc close path must invalidate delayed actions')
  // B4-B: the modal Quick and its Quick→Full promotion are retired — no
  // promotion callback/option survives in the production source.
  assert.ok(!open.includes('onViewFull'),
    'the retired promotion callback must not reappear in the open path')
  assert.ok(!open.includes('restoreState'),
    'the retired Quick→Full restore input must not reappear in the open path')
})

test('review: a scoped viewer never re-arms acknowledged global failures (review P2)', async () => {
  const h = makeHarness()
  h.setJobs([job({ id: 'j1', label: 'failed job', status: 'failed' })])
  const listing = h.runtime.refreshCatalog()
  h.settleListing(0, [
    child({ id: 'child-1' as SessionId, label: 'a', mode: 'one-shot', depth: 1 }),
  ])
  await listing
  // The user sees the failed job in the global browser and acknowledges it.
  h.runtime.acknowledge(['job:j1'])
  assert.equal(h.summaries().at(-1)!.failedAttention, 0, 'the acknowledged failure must be quiet')
  // A workflow-scoped viewer opens (jobs are filtered out of the rows) and closes.
  h.runtime.setScope({ kind: 'subagents', childIds: ['child-1'] })
  assert.ok(!h.commits().at(-1)!.some(row => row.kind === 'job'), 'scoped rows must exclude jobs')
  h.runtime.setScope({ kind: 'all' })
  // The global browser returns: the previously acknowledged failure stays
  // acknowledged — never re-armed by the scoped round-trip.
  assert.equal(h.summaries().at(-1)!.failedAttention, 0,
    'a scoped round-trip must not re-arm acknowledged global failures')
  assert.equal(h.summaries().at(-1)!.failedTotal, 1, 'the global failure total stays intact')
})

// ---------------------------------------------------------------------------
// Catalog refresh coalescing (surface-owned single-flight gate)
// ---------------------------------------------------------------------------

test('the surface coalesces every production catalog refresh through one gate', () => {
  // Exactly ONE production start point: the surface-owned coalescing gate.
  // Any other direct `refreshCatalog()` call in the surface is a bypass that
  // restores the refresh storm (N invalidations -> N full descendant reads).
  const starts = taskSource.split('.refreshCatalog()').length - 1
  assert.equal(starts, 1,
    `the surface must have exactly one refreshCatalog() start point (the gate); found ${starts}`)
  const gateStart = taskSource.indexOf('const startTaskCatalogRefresh = ')
  const gateEnd = taskSource.indexOf('const settleTaskCatalogRefresh = ')
  assert.ok(gateStart >= 0 && gateEnd > gateStart, 'the surface must define the coalescing gate')
  const gate = taskSource.slice(gateStart, gateEnd)
  // Ownership state must be committed BEFORE the synchronous factory runs: a
  // re-entrant invalidation from the loading commit has to observe in-flight.
  assert.ok(gate.includes('taskCatalogRefreshInFlight = true'),
    'the gate must claim in-flight before starting the traversal')
  assert.ok(gate.indexOf('taskCatalogRefreshInFlight = true') < gate.indexOf('runOwned('),
    'in-flight must be set before runOwned invokes the factory')
  // The browser open and the Full Task Center R path must both route through
  // the gate, never a direct bypass.
  const open = taskSource.slice(
    taskSource.indexOf('const openTasksBrowser = ('),
    taskSource.indexOf('const handleWorkflowAction'),
  )
  assert.ok(!open.includes('refreshCatalog'),
    'browser open / R must never call refreshCatalog() directly')
  assert.ok(open.includes('refreshAgents()'),
    'browser open / R must invalidate through the coalesced gate')
  // The session-generation reset must invalidate the gate: an old session's
  // slow traversal may not hold back (or clear) the new session's gate.
  const reset = taskSource.slice(taskSource.indexOf('resetTasks() {'))
  assert.ok(reset.includes('taskCatalogRefreshGeneration += 1'),
    'a session-generation bump must invalidate the coalescing gate')
  // `agent/status` stays runtime-only: it must never enter the catalog gate.
  // (`the runner wires agent/status to the membership-gated RUNTIME-only
  // refresh` above locks the full routing; this keeps the coalescing guard
  // self-contained.)
  const agentStatus = routingSource.slice(
    routingSource.indexOf('const routeAgentStatus = '),
    routingSource.indexOf('const routeProviderRefresh = '),
  )
  assert.ok(!agentStatus.includes('refreshAgents()'),
    'agent/status must never trigger a catalog refresh through the coalescing gate')
})

test('regression: acknowledge/setScope commit the CURRENT roster, never a stale catalog snapshot', async () => {
  const h = makeHarness()
  h.setJobs([{ id: 'j1', kind: 'bash', label: 'job j1', status: 'running', startedAt: 1 }])
  const listing = h.runtime.refreshCatalog()
  h.settleListing(0, [child({ activity: 'inactive' })])
  await listing
  assert.equal(jobStatus(h.commits().at(-1)!), 'running')
  assert.equal(h.summaries().at(-1)!.runningJobs, 1)
  // The Job settles on the Host AFTER the catalog read landed. A runtime-only
  // refresh commits the failure...
  h.setJobs([{ id: 'j1', kind: 'bash', label: 'job j1', status: 'failed', startedAt: 1, finishedAt: 2 }])
  h.runtime.refreshRuntime()
  assert.equal(jobStatus(h.commits().at(-1)!), 'failed')
  // ...and the ACKNOWLEDGE commit must keep committing the CURRENT roster: a
  // catalog-snapshot fallback would resurrect the pre-settlement `running`
  // row, zero the failure ledger and repaint a wrong active-job count.
  h.runtime.acknowledge(['job:j1'])
  assert.equal(jobStatus(h.commits().at(-1)!), 'failed',
    'acknowledge must not resurrect the catalog-time roster')
  assert.equal(h.summaries().at(-1)!.failedAttention, 0, 'the visible failure is acknowledged')
  assert.equal(h.summaries().at(-1)!.failedTotal, 1, 'the failure is still counted')
  assert.equal(h.summaries().at(-1)!.runningJobs, 0, 'a settled job is not running')
  // setScope re-commits through the SAME rule.
  h.runtime.setScope({ kind: 'subagents', childIds: ['child-a'] })
  assert.equal(h.summaries().at(-1)!.runningJobs, 0,
    'setScope must not resurrect the catalog-time roster either')
})
