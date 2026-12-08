import assert from 'node:assert/strict'
import { test } from 'vitest'
import { compositionSource } from '../support/composition-surface.ts'
import { aliasAwareConstructionSites, parseSources, productionSources } from '../support/owner-modules.ts'

const indexSource = compositionSource()

// Each alias-aware traversal inspects the whole production AST; bound the scan,
// not the default budget for a small behavioral test.
test('surface resources are constructed in their lifetime owners', { timeout: 30_000 }, () => {
  const snapshot = parseSources(productionSources())
  for (const [name, owner] of [
    ['createProcessTui', 'src/app/surface/runtime.ts'],
    ['createOpeningJournal', 'src/app/surface/runtime.ts'],
    ['TaskBrowserRuntime', 'src/app/surface/task-runtime.ts'],
    ['PluginManagerController', 'src/app/surface/plugin-manager-runtime.ts'],
  ]) assert.deepEqual(aliasAwareConstructionSites(name!, snapshot), [owner], name)
  // Standalone TuiApp legitimately constructs a default store when none is injected.
  const statusSites = aliasAwareConstructionSites('StatusStore', snapshot)
  assert.ok(statusSites.includes('src/app/surface/runtime.ts'))
  assert.ok(!statusSites.some(file => file === 'src/index.ts' || file === 'src/app/bootstrap.ts' || file.startsWith('src/app/bootstrap/')))
})

test('the mounted TuiApp has exactly one lifetime owner', () => {
  // The runner borrows the mounted reference; only the surface owner releases it.
  assert.match(indexSource, /app = surface\.app/u, 'the runner borrows the mounted app from the surface owner')
  assert.doesNotMatch(indexSource, /app\?\.dispose\(\)/u, 'the runner must not dispose the mounted app')
  assert.doesNotMatch(indexSource, /app\.dispose\(\)/u, 'the runner must not dispose the mounted app')
})
