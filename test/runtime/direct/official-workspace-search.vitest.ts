/**
 * Unit contract for the bounded official workspace search cache
 * (`runtime/direct/file-completion/official-workspace-search.ts`, M6-1/F5-B
 * §4.4): at most four resident official indexes, least-recently-read eviction
 * while idle, no eviction of an index that is still answering, one temporary
 * official search when every slot is busy, `tool/result` invalidation, and a
 * disposal that aborts and releases every index.
 *
 * The official `WorkspaceFileSearch` itself is the published DSH primitive; it
 * is never re-implemented here.
 *
 * @module @xmoon76/dsh-pi-tui/official-workspace-search.test
 */

import assert from 'node:assert/strict'
import { test, vi } from 'vitest'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  DEFAULT_FILE_SEARCH_MAX_RESULTS,
  WorkspaceFileSearch,
} from '@deepseek-ai/dsh-file-reference-local/search'
import { OfficialWorkspaceSearchPool } from '../../../src/runtime/direct/file-completion/official-workspace-search.ts'
import { testLifecycle, type TestLifecycle } from '../../support/temp-lifecycle.ts'

const abort = new AbortController().signal

function fixtureRoot(life: TestLifecycle, label: string, file: string): string {
  const root = life.tempDir(`dsh-f5b-search-${label}-`)
  writeFileSync(join(root, file), 'x')
  return root
}

test('real workspace queries reuse an index and evict the least-recently-read idle index', async t => {
  const life = testLifecycle({ after: t.onTestFinished })
  const roots = ['a', 'b', 'c', 'd', 'e'].map(label => ({ workspaceId: label, path: fixtureRoot(life, `cap-${label}`, `${label}.ts`) }))
  const pool = new OfficialWorkspaceSearchPool()
  const list = vi.spyOn(WorkspaceFileSearch.prototype, 'list')
  const dispose = vi.spyOn(WorkspaceFileSearch.prototype, 'dispose')
  try {
    for (const root of roots.slice(0, 4)) {
      assert.deepEqual(await pool.list(root, root.workspaceId, abort), [{ path: `${root.workspaceId}.ts`, kind: 'file' }])
    }
    const indexes = [...list.mock.contexts]
    assert.equal(new Set(indexes).size, 4)
    assert.deepEqual(await pool.list(roots[0]!, 'a', abort), [{ path: 'a.ts', kind: 'file' }])
    assert.equal(list.mock.contexts.at(-1), indexes[0], 're-read reuses the exact official index')
    assert.deepEqual(await pool.list(roots[4]!, 'e', abort), [{ path: 'e.ts', kind: 'file' }])
    assert.deepEqual(dispose.mock.contexts, [indexes[1]], 'the second index is now least-recently-read')
    const fifth = list.mock.contexts.at(-1)
    pool.dispose()
    assert.equal(dispose.mock.contexts.length, 5)
    assert.deepEqual(new Set(dispose.mock.contexts), new Set([...indexes, fifth]))
  } finally {
    pool.dispose()
    list.mockRestore()
    dispose.mockRestore()
  }
})

test('all four in-flight indexes survive a fifth temporary official search', async t => {
  const life = testLifecycle({ after: t.onTestFinished })
  const roots = ['a', 'b', 'c', 'd', 'e'].map(label => ({ workspaceId: label, path: fixtureRoot(life, `busy-${label}`, `${label}.ts`) }))
  const pool = new OfficialWorkspaceSearchPool()
  const list = vi.spyOn(WorkspaceFileSearch.prototype, 'list')
  const dispose = vi.spyOn(WorkspaceFileSearch.prototype, 'dispose')
  try {
    const answers = roots.map(root => pool.list(root, root.workspaceId, abort))
    const settled = await Promise.allSettled(answers)
    const indexes = [...list.mock.contexts]
    assert.equal(new Set(indexes).size, 5)
    assert.deepEqual(settled, roots.map(root => ({ status: 'fulfilled', value: [{ path: `${root.workspaceId}.ts`, kind: 'file' }] })))
    assert.deepEqual(dispose.mock.contexts, [indexes[4]], 'only the temporary fifth index is released')
    for (const [index, root] of roots.slice(0, 4).entries()) {
      await pool.list(root, root.workspaceId, abort)
      assert.equal(list.mock.contexts.at(-1), indexes[index], 'the busy resident was retained')
    }
  } finally {
    pool.dispose()
    list.mockRestore()
    dispose.mockRestore()
  }
})

test('invalidateAll marks every resident index stale; dispose aborts and releases them', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const root = fixtureRoot(life, 'invalidate', 'before.ts')
  const pool = new OfficialWorkspaceSearchPool()
  const original = WorkspaceFileSearch.prototype.invalidate
  let invalidations = 0
  WorkspaceFileSearch.prototype.invalidate = function invalidateSpy(this: WorkspaceFileSearch): void {
    invalidations += 1
    original.call(this)
  }
  try {
    await pool.list({ workspaceId: 'w', path: root }, 'before', abort)
    pool.invalidateAll()
    assert.equal(invalidations, 1, 'the Host tool/result hook invalidates the ONE resident index')
    mkdirSync(join(root, 'later'))
    writeFileSync(join(root, 'later', 'after.ts'), 'x')
    // The official stale index answers while its replacement builds; the
    // rebuilt index observes the new path on a later bare query.
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const items = await pool.list({ workspaceId: 'w', path: root }, 'after', abort)
      if (items.some(item => item.path === 'later/after.ts')) break
      await new Promise(resolve => setTimeout(resolve, 25))
    }
    const items = await pool.list({ workspaceId: 'w', path: root }, 'after', abort)
    assert.ok(items.some(item => item.path === 'later/after.ts'),
      `the invalidated index never observed the new file: ${JSON.stringify(items)}`)
    assert.ok(items.length <= DEFAULT_FILE_SEARCH_MAX_RESULTS)
  } finally {
    WorkspaceFileSearch.prototype.invalidate = original
    pool.dispose()
  }
  await assert.rejects(pool.list({ workspaceId: 'w', path: root }, 'x', abort), /disposed/u)
})
