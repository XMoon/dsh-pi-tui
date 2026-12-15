/**
 * Unit contract for the official workspace-search wrapper
 * (`runtime/direct/file-completion/official-workspace-search.ts`, M6-1/F5-B).
 *
 * DSH 0.3.0 removed the `@deepseek-ai/dsh-file-reference-local/search`
 * primitive; the sessionless surface now consumes the official Host
 * `workspaceFiles.search` service. This suite proves the wrapper's only own
 * policy: the fixed result cap, the kind mapping, the fixed request defaults,
 * the scope root forwarding and the fail-closed missing-backend path.
 *
 * @module @xmoon76/dsh-pi-tui/official-workspace-search.test
 */

import assert from 'node:assert/strict'
import { test } from 'vitest'
import {
  OfficialWorkspaceSearchPool,
  type OfficialWorkspaceSearchBackend,
} from '../../../src/runtime/direct/file-completion/official-workspace-search.ts'

const abort = new AbortController().signal

function backendOf(
  matches: readonly { readonly path: string; readonly type: string }[],
): { backend: OfficialWorkspaceSearchBackend; calls: Array<{ scope: unknown; request: unknown }> } {
  const calls: Array<{ scope: unknown; request: unknown }> = []
  return {
    calls,
    backend: {
      async search(scope, request) {
        calls.push({ scope, request })
        return { matches }
      },
    },
  }
}

test('maps official matches to HostFileCandidate kinds and forwards the fixed request defaults', async () => {
  const { backend, calls } = backendOf([
    { path: 'src/a.ts', type: 'file' },
    { path: 'src', type: 'directory' },
    { path: 'link-like', type: 'other' },
  ])
  const pool = new OfficialWorkspaceSearchPool(backend)
  const result = await pool.list({ workspaceId: 'w1', path: '/abs/root' }, 'a', abort)
  assert.deepEqual(result, [
    { path: 'src/a.ts', kind: 'file' },
    { path: 'src', kind: 'directory' },
  ])
  assert.deepEqual(calls, [{
    scope: { workspaceRoot: '/abs/root' },
    request: { query: 'a', excludedPaths: [], includeHidden: false, respectGitignore: true },
  }])
})

test('caps the returned candidates at the fixed result cap (20)', async () => {
  const { backend } = backendOf(
    Array.from({ length: 50 }, (_, index) => ({ path: `f${index}.ts`, type: 'file' })),
  )
  const pool = new OfficialWorkspaceSearchPool(backend)
  const result = await pool.list({ workspaceId: 'w1', path: '/abs/root' }, 'f', abort)
  assert.equal(result.length, 20)
  assert.equal(result[0]?.path, 'f0.ts')
  assert.equal(result[19]?.path, 'f19.ts')
})

test('a missing backend is an explicit unavailable capability, never an empty answer', async () => {
  const pool = new OfficialWorkspaceSearchPool(undefined)
  await assert.rejects(
    () => pool.list({ workspaceId: 'w1', path: '/abs/root' }, 'a', abort),
    /workspace search backend is unavailable/u,
  )
})

test('a backend throw propagates and an aborted signal prevents the search', async () => {
  const aborted = new AbortController()
  aborted.abort()
  const pool = new OfficialWorkspaceSearchPool({
    async search() { throw new Error('should not run') },
  })
  await assert.rejects(() => pool.list({ workspaceId: 'w1', path: '/abs/root' }, 'a', aborted.signal))
  const failing = new OfficialWorkspaceSearchPool({
    async search() { throw new Error('backend failure') },
  })
  await assert.rejects(
    () => failing.list({ workspaceId: 'w1', path: '/abs/root' }, 'a', abort),
    /backend failure/u,
  )
  failing.invalidateAll()
  failing.dispose()
})
