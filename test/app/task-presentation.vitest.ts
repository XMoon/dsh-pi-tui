import assert from 'node:assert/strict'
import { test } from 'vitest'
import { projectTaskItems, type TaskPresentationProjectionOptions } from '../../src/app/surface/task-presentation.ts'
import type { TaskPanelItem } from '../../src/app/surface/task-presentation.ts'

const options = (patch: Partial<TaskPresentationProjectionOptions> = {}): TaskPresentationProjectionOptions => ({
  scope: 'all', query: '', typeFilter: null, expandedIds: new Set(), collapsedIds: new Set(), ...patch,
})

const rows: TaskPanelItem[] = [
  { value: 'agent:a', label: 'a', status: 'inactive', active: false, source: 'subagent', type: 'subagent', parentId: undefined, depth: 1, hasChildren: true },
  { value: 'agent:a1', label: 'a1', status: 'completed', active: false, source: 'subagent', type: 'subagent', parentId: 'agent:a', depth: 2 },
  { value: 'agent:a2', label: 'a2', status: 'running', active: true, source: 'subagent', type: 'subagent', parentId: 'agent:a', depth: 2 },
  { value: 'job:b', label: 'b', status: 'running', active: true, source: 'job', type: 'bash', parentId: undefined, depth: 0 },
]

test('active projection closes ancestors without reordering durable preorder', () => {
  const projection = projectTaskItems(rows, options({ scope: 'active' }))
  assert.deepEqual(projection.rows.map(row => row.value), ['agent:a', 'agent:a2', 'job:b'])
  assert.equal(projection.rows[0]!.ancestorContext, true)
  assert.equal(projection.rows[1]!.ancestorContext, false)
})

test('scope and type filters stay orthogonal', () => {
  const projection = projectTaskItems(rows, options({ scope: 'all', typeFilter: 'bash' }))
  assert.deepEqual(projection.rows.map(row => row.value), ['job:b'])
  const activeSubagents = projectTaskItems(rows, options({ scope: 'active', typeFilter: 'subagent' }))
  assert.deepEqual(activeSubagents.rows.map(row => row.value), ['agent:a', 'agent:a2'])
})

test('Tracked defaults to the complete settled Subagent tree and keeps connector order', () => {
  const settled = rows.map(row => row.value === 'agent:a2' ? { ...row, status: 'completed', active: false } : row)
  const projection = projectTaskItems(settled, options())
  assert.deepEqual(projection.rows.map(row => row.value), ['agent:a', 'agent:a1', 'agent:a2', 'job:b'])
  assert.equal(projection.rows[0]!.expanded, true)
  assert.match(projection.rows[1]!.treePrefix ?? '', /├─/)
  assert.match(projection.rows[2]!.treePrefix ?? '', /└─/)
  const collapsed = projectTaskItems(settled, options({ scope: 'all', collapsedIds: new Set(['agent:a']) }))
  assert.deepEqual(collapsed.rows.map(row => row.value), ['agent:a', 'job:b'])
  assert.equal(collapsed.rows[0]!.expanded, false)
  const explicit = projectTaskItems(settled, options({
    scope: 'all',
    expandedIds: new Set(['agent:a']),
    collapsedIds: new Set(['agent:a']),
  }))
  assert.deepEqual(explicit.rows.map(row => row.value), ['agent:a', 'job:b'])
  assert.equal(explicit.rows[0]!.expanded, false, 'an explicit collapse outranks an explicit expand')
})

test('Tracked expands every settled Subagent parent at depth without reordering the catalog', () => {
  const tree: TaskPanelItem[] = [
    { value: 'agent:root', label: 'root', status: 'inactive', active: false, source: 'subagent', type: 'subagent', depth: 1, hasChildren: true },
    { value: 'agent:old', label: 'old', status: 'inactive', active: false, source: 'subagent', type: 'subagent', parentId: 'agent:root', depth: 2, hasChildren: true },
    { value: 'agent:leaf', label: 'leaf', status: 'inactive', active: false, source: 'subagent', type: 'subagent', parentId: 'agent:old', depth: 3 },
    { value: 'agent:side', label: 'side', status: 'inactive', active: false, source: 'subagent', type: 'subagent', parentId: 'agent:root', depth: 2, hasChildren: true },
    { value: 'agent:side-leaf', label: 'side leaf', status: 'inactive', active: false, source: 'subagent', type: 'subagent', parentId: 'agent:side', depth: 3 },
    { value: 'agent:live', label: 'live', status: 'running', active: true, source: 'subagent', type: 'subagent', parentId: 'agent:root', depth: 2 },
    { value: 'job:build', label: 'build', status: 'completed', active: false, source: 'job', type: 'bash', depth: 0 },
  ]
  const projection = projectTaskItems(tree, options())
  assert.deepEqual(projection.rows.map(row => row.value),
    ['agent:root', 'agent:old', 'agent:leaf', 'agent:side', 'agent:side-leaf', 'agent:live', 'job:build'])
  for (const id of ['agent:root', 'agent:old', 'agent:side']) {
    assert.equal(projection.rows.find(row => row.value === id)?.expanded, true, `${id} defaults expanded`)
  }
  const middleCollapsed = projectTaskItems(tree, options({ collapsedIds: new Set(['agent:old']) }))
  assert.deepEqual(middleCollapsed.rows.map(row => row.value),
    ['agent:root', 'agent:old', 'agent:side', 'agent:side-leaf', 'agent:live', 'job:build'])
  assert.equal(middleCollapsed.rows.find(row => row.value === 'agent:old')?.expanded, false)
  assert.equal(middleCollapsed.rows.find(row => row.value === 'agent:root')?.expanded, true)
  // Active keeps its existing membership rule: the unrelated settled
  // branches never join just because Tracked now expands them.
  const active = projectTaskItems(tree, options({ scope: 'active' }))
  assert.deepEqual(active.rows.map(row => row.value), ['agent:root', 'agent:live'])
})

test('query auto-expands matching descendants and keeps their lineage', () => {
  const projection = projectTaskItems(rows, options({ query: 'a2' }))
  assert.deepEqual(projection.rows.map(row => row.value), ['agent:a', 'agent:a2'])
  assert.equal(projection.rows[0]!.ancestorContext, true)
})

test('Quick can surface an attention row when no work is active', () => {
  const failed = rows.map(row => row.value === 'agent:a2' || row.value === 'job:b'
    ? { ...row, status: 'failed', active: false, attention: true }
    : row)
  const projection = projectTaskItems(failed, options({ scope: 'active', includeAttentionInActive: true }))
  assert.deepEqual(projection.rows.map(row => row.value), ['agent:a', 'agent:a2', 'job:b'])
})

test('Active + search: a matching inactive branch keeps its RUNNING lineage (PR review M3)', () => {
  const items: TaskPanelItem[] = [
    { value: 'agent:planner', label: 'planner', status: 'inactive', active: false, source: 'subagent', type: 'subagent', parentId: undefined, depth: 1, hasChildren: true },
    { value: 'agent:coder', label: 'coder', status: 'running', active: true, source: 'subagent', type: 'subagent', parentId: 'agent:planner', depth: 2 },
  ]
  // /planner under Active: the branch context + the running child join —
  // the Active view never degrades to an isolated inactive row.
  const projection = projectTaskItems(items, options({ scope: 'active', query: 'planner' }))
  assert.deepEqual(projection.rows.map(row => row.value), ['agent:planner', 'agent:coder'])
  assert.equal(projection.rows[0]!.ancestorContext, true, 'the matching inactive ancestor is context')
  assert.equal(projection.rows[1]!.ancestorContext, false)
})

test('Active + search: a matching dead branch stays OUT of the Active view (PR review M3)', () => {
  const items: TaskPanelItem[] = [
    { value: 'agent:old', label: 'old project', status: 'inactive', active: false, source: 'subagent', type: 'subagent', parentId: undefined, depth: 1, hasChildren: true },
    { value: 'agent:old-child', label: 'child', status: 'inactive', active: false, source: 'subagent', type: 'subagent', parentId: 'agent:old', depth: 2 },
    { value: 'job:build', label: 'build', status: 'running', active: true, source: 'job', type: 'bash', parentId: undefined, depth: 0 },
  ]
  const projection = projectTaskItems(items, options({ scope: 'active', query: 'old' }))
  assert.deepEqual(projection.rows.map(row => row.value), [],
    'the fully-settled matching branch must not appear (and the non-matching running job is not part of this query)')
})

test('a deep/long tree projects linearly (no per-node subtree re-scan)', () => {
  // 300-node straight chain: the O(n) fold must not blow up the projection
  // (a quadratic implementation re-scans every ancestor per node).
  const depth = 300
  const chain: TaskPanelItem[] = []
  for (let i = 1; i <= depth; i += 1) {
    chain.push({
      value: `agent:n${i}`, label: `n${i}`, status: i === depth ? 'running' : 'inactive',
      active: i === depth,
      source: 'subagent', type: 'subagent',
      parentId: i === 1 ? undefined : `agent:n${i - 1}`,
      depth: i, hasChildren: i < depth,
    })
  }
  const start = performance.now()
  const projection = projectTaskItems(chain, options({ scope: 'active' }))
  const elapsed = performance.now() - start
  assert.equal(projection.rows.length, depth, 'the whole active lineage stays visible')
  assert.ok(elapsed < 500, `linear projection expected, took ${elapsed.toFixed(1)}ms`)
  // Every ancestor of the running leaf must be a context row.
  assert.equal(projection.rows.filter(row => row.ancestorContext === true).length, depth - 1)
})

test('Active+search worst case stays fast: every branch matches the query (PR review M2)', () => {
  // A query that matches EVERY inactive branch root exercises the
  // branch-membership propagation (and the include-with-ancestors walk)
  // on the full depth — the case the empty-query linear test misses.
  const depth = 300
  const chain: TaskPanelItem[] = []
  for (let i = 1; i <= depth; i += 1) {
    chain.push({
      value: `agent:n${i}`, label: `match ${i}`, status: i === depth ? 'running' : 'inactive',
      active: i === depth,
      source: 'subagent', type: 'subagent',
      parentId: i === 1 ? undefined : `agent:n${i - 1}`,
      depth: i, hasChildren: i < depth,
    })
  }
  const start = performance.now()
  const projection = projectTaskItems(chain, options({ scope: 'active', query: 'match' }))
  const elapsed = performance.now() - start
  assert.equal(projection.rows.length, depth, 'the matching lineage stays complete')
  assert.ok(elapsed < 500, `worst-case search expected linear-ish, took ${elapsed.toFixed(1)}ms`)
})

// ── Full Tracked terminal-Job disclosure projection ────────────────────────

const jobStatusRows: TaskPanelItem[] = [
  { value: 'job:running', label: 'running', status: 'running', active: true, source: 'job', type: 'bash' },
  { value: 'job:stopping', label: 'stopping', status: 'stopping', active: true, source: 'job', type: 'bash' },
  { value: 'job:completed', label: 'completed', status: 'completed', active: false, source: 'job', type: 'bash' },
  { value: 'job:failed', label: 'failed', status: 'failed', active: false, source: 'job', type: 'bash' },
  { value: 'job:timed-out', label: 'timed out', status: 'timed_out', active: false, source: 'job', type: 'bash' },
  { value: 'job:lost', label: 'lost', status: 'lost', active: false, source: 'job', type: 'bash' },
]

test('hideInactiveJobs keeps only running/stopping Job rows without reordering', () => {
  const items: TaskPanelItem[] = [
    ...jobStatusRows,
    { value: 'agent:root', label: 'root', status: 'inactive', active: false, source: 'subagent', type: 'subagent', depth: 1, hasChildren: true },
    { value: 'agent:child', label: 'child', status: 'inactive', active: false, source: 'subagent', type: 'subagent', parentId: 'agent:root', depth: 2 },
    { value: 'question:q1', label: 'answer me', status: 'Awaiting answer', source: 'question' },
  ]
  const hidden = projectTaskItems(items, options({ hideInactiveJobs: true }))
  assert.deepEqual(hidden.rows.map(row => row.value),
    ['job:running', 'job:stopping', 'agent:root', 'agent:child', 'question:q1'])
  const all = projectTaskItems(items, options({ hideInactiveJobs: false }))
  assert.deepEqual(all.rows.map(row => row.value),
    ['job:running', 'job:stopping', 'job:completed', 'job:failed', 'job:timed-out', 'job:lost', 'agent:root', 'agent:child', 'question:q1'])
  assert.deepEqual(projectTaskItems(items, options()).rows.map(row => row.value),
    all.rows.map(row => row.value), 'the option defaults to false')
})

test('hideInactiveJobs does not change the Active projection or type/query matching', () => {
  const active = projectTaskItems(jobStatusRows, options({ scope: 'active', hideInactiveJobs: true }))
  assert.deepEqual(active.rows.map(row => row.value), ['job:running', 'job:stopping'])
  assert.deepEqual(projectTaskItems(jobStatusRows, options({ scope: 'active' })).rows.map(row => row.value),
    ['job:running', 'job:stopping'])
  const typed = projectTaskItems(jobStatusRows, options({ typeFilter: 'bash', hideInactiveJobs: true }))
  assert.deepEqual(typed.rows.map(row => row.value), ['job:running', 'job:stopping'])
  const queried = projectTaskItems(jobStatusRows, options({ query: 'failed', hideInactiveJobs: false }))
  assert.deepEqual(queried.rows.map(row => row.value), ['job:failed'],
    'the search caller opts OUT of hiding so a terminal Job is matchable')
  assert.equal(queried.matchedIds.has('job:failed'), true)
  const hiddenQuery = projectTaskItems(jobStatusRows, options({ query: 'failed', hideInactiveJobs: true }))
  assert.deepEqual(hiddenQuery.rows.map(row => row.value), [],
    'the opt-in alone never filters search membership; the panel decides by clearing it for a query')
})

test('a Job whose kind is subagent stays source job and is never mixed into the Subagent tree', () => {
  const items: TaskPanelItem[] = [
    { value: 'job:subagent-bg', label: 'subagent job · bg', status: 'completed', active: false, source: 'job', type: 'subagent' },
    { value: 'agent:live', label: 'live child', status: 'inactive', active: false, source: 'subagent', type: 'subagent' },
  ]
  const projection = projectTaskItems(items, options({ hideInactiveJobs: true }))
  assert.deepEqual(projection.rows.map(row => row.value), ['agent:live'])
  const byType = projectTaskItems(items, options({ typeFilter: 'subagent', hideInactiveJobs: false }))
  assert.deepEqual(byType.rows.map(row => row.value), ['job:subagent-bg', 'agent:live'],
    'the real Job kind matches the type filter; source stays independent')
})

test('task search uses official fuzzy identity keys and substring-only detail keys', () => {
  const items: TaskPanelItem[] = [
    { value: 'agent:a', label: 'compact build', group: 'subagents', status: 'running', active: true, source: 'subagent', type: 'subagent' },
    { value: 'agent:b', label: 'Refactor build', group: 'subagents', status: 'done', active: false, source: 'subagent', type: 'subagent' },
    { value: 'job:detail', label: 'Other', group: 'jobs', status: 'idle', active: false, source: 'job', type: 'bash', detail: 'c-o-m-p detail' },
    { value: 'job:suffix', label: 'Other two', group: 'jobs', status: 'idle', active: false, source: 'job', type: 'bash', suffix: 'compact-suffix' },
    { value: 'job:status', label: 'Other three', group: 'jobs', status: 'compact-status', active: false, source: 'job', type: 'bash' },
  ]
  const ids = (query: string): string[] =>
    projectTaskItems(items, options({ query })).rows.map(row => row.value)
  assert.deepEqual(ids('cpt'), ['agent:a'], 'label word-start fuzzy matches; detail/suffix/status never scatter')
  assert.deepEqual(ids('sbg'), ['agent:a', 'agent:b'], 'group is a fuzzy identity key')
  assert.deepEqual(ids('compact build'), ['agent:a'], 'every whitespace term must match')
  assert.deepEqual(ids('comp'), ['agent:a', 'job:suffix', 'job:status'],
    'suffix and status support only contiguous substrings, never scattered letters')
  assert.deepEqual(ids('c-o-m-p'), ['job:detail'], 'detail matches only as a contiguous substring')
  assert.deepEqual(ids('cptx'), [], 'a missing term keeps the result empty')
})
