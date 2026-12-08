/**
 * Shared Split process primitives: the status-request identity a real Host or
 * Client answers with, and the `EntryProcess` exit wait's timer hygiene. Both
 * are consumed by the Fresh Profile smoke, the Vitest Process/Upgrade scenes
 * and the Supervisor; the packed Release qualification itself lives in the
 * `split-process` CI job and is proven by real runs, not by this file.
 *
 * @module split-entry-process.vitest
 */

import assert from 'node:assert/strict'
import { test } from 'vitest'
import { writeFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { testLifecycle } from '../support/temp-lifecycle.ts'
import { statusMatches } from '../../scripts/lib/split-smoke-processes.mjs'

const ROOT = join(import.meta.dirname, '..', '..')

test('a stale or unrelated record cannot satisfy a new status request id', () => {
  const stale = { m4a0: 'status', requestId: 'status-1', pid: 10 }
  const fresh = { m4a0: 'status', requestId: 'status-2', pid: 10 }
  const unrelated = { m4a0: 'qualification', requestId: 'status-2', pid: 10 }
  assert.equal(statusMatches(stale, 'status-2'), false)
  assert.equal(statusMatches(fresh, 'status-2'), true)
  assert.equal(statusMatches(unrelated, 'status-2'), false)
})

test('a completed waitForExit does not leave its deadline holding the process', { timeout: 20_000 }, (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const dir = life.tempDir('split-process-wait-exit-')
  const entry = join(dir, 'exit-now.mjs')
  writeFileSync(entry, 'process.exit(0)\n')
  const probe = `
    import { createSplitProcessScope } from ${JSON.stringify(pathToFileURL(join(ROOT, 'scripts', 'lib', 'split-smoke-processes.mjs')).href)}
    const { EntryProcess } = createSplitProcessScope()
    const child = new EntryProcess('probe', ${JSON.stringify(entry)}, {
      cwd: ${JSON.stringify(dir)},
      env: { ...process.env },
      anchor: ${JSON.stringify(join(dir, 'anchor.json'))},
      profile: 'pi-tui',
      scratch: ${JSON.stringify(dir)},
    })
    const exit = await child.waitForExit(60_000)
    if (exit.code !== 0 || exit.signal !== null) {
      console.error('unexpected probe exit:', JSON.stringify(exit))
      process.exit(1)
    }
  `
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', probe], {
    encoding: 'utf8',
    timeout: 15_000,
  })
  assert.equal(
    result.status,
    0,
    `the probe did not exit after waitForExit: status=${String(result.status)} signal=${String(result.signal)} ${result.stderr || String(result.error ?? '')}`,
  )
})
