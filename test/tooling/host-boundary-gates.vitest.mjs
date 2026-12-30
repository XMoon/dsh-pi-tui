import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, sep } from 'node:path'
import { test } from 'vitest'
import { fileURLToPath } from 'node:url'
import { parse as parseYaml } from 'yaml'

import {
  classifyDeprecatedReaders,
  collectSourceFiles,
  DEPRECATED_READER_ALLOWLIST,
  scanDeprecatedReaders,
  scanSessionEvents,
} from '../../scripts/check-no-session-events.mjs'
import { testLifecycle } from '../support/temp-lifecycle.ts'

const CI_WORKFLOW = new URL('../../.github/workflows/ci.yml', import.meta.url)
const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const PACKAGE_JSON = join(REPO_ROOT, 'package.json')

test('Source Mode runs the Remote fixture after the vendored build, without duplicating npm compatibility', () => {
  const { jobs } = parseYaml(readFileSync(CI_WORKFLOW, 'utf8'))
  const steps = jobs['source-checks'].steps
  const build = steps.findIndex(step => step.run === 'pnpm build:fork')
  const fixture = steps.findIndex(step => step.run === 'pnpm smoke:remote-session-read')
  assert.ok(build >= 0 && fixture > build)
  assert.equal(steps[fixture].if, "env.DSH_MODE == 'source'")
  assert.ok(jobs['client-family-compat'].steps.some(step => step.run === 'pnpm compat:dsh:client-family'))
})

test('npm Split qualification builds the vendored pi-tui before running split tests', () => {
  const { jobs } = parseYaml(readFileSync(CI_WORKFLOW, 'utf8'))
  for (const name of ['split-process-core', 'split-process', 'split-process-upgrade']) {
    const steps = jobs[name].steps
    const build = steps.findIndex(step => step.run === 'pnpm build:fork')
    const run = steps.findIndex(step => step.run === 'bash scripts/ci-split-qualification.sh')
    assert.ok(build >= 0 && run > build, `${name} must build vendored pi-tui before Split tests`)
  }
})

// ── deprecated synchronous Session history reader freeze (WP2) ─────────────

/** Write one synthetic source file under a temp root at `relPath`. */
function syntheticSource(life, label, relPath, content) {
  const root = life.tempDir(label)
  const path = join(root, relPath)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, content)
  return { root, path }
}

test('the gate scans production src/** only, never test fixtures', () => {
  const files = collectSourceFiles()
  assert.ok(files.length > 0)
  for (const path of files) {
    assert.ok(path.startsWith(join(REPO_ROOT, 'src') + sep), `scanned outside src: ${path}`)
    assert.ok(!path.includes(`${sep}test${sep}`), `scanned a test fixture: ${path}`)
  }
})

test('a NEW production deprecated-reader call is rejected (snapshotEvents / eventAt / ownEvents)', (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  for (const [call, line] of [
    ['snapshotEvents', 'export const events = session.snapshotEvents()\n'],
    ['eventAt', 'export const event = session.eventAt(seq)\n'],
    ['ownEvents', 'export const events = session.ownEvents()\n'],
  ]) {
    const { root, path } = syntheticSource(life, `gate-${call}-`, 'src/new-reader.ts', line)
    const offenders = scanDeprecatedReaders([path], { root })
    assert.equal(offenders.length, 1, `${call} must be detected`)
    assert.equal(offenders[0].call, call)
    const { unallowed, stale } = classifyDeprecatedReaders(offenders, [])
    assert.equal(unallowed.length, 1, `${call} must be rejected without an allowance`)
    assert.deepEqual(stale, [])
  }
})

test('a whitespace or newline form of a deprecated reader is still detected', (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  for (const [call, content] of [
    ['snapshotEvents', 'export const a = session.snapshotEvents ()\n'],
    ['eventAt', 'export const b = session.eventAt\n  (seq)\n'],
    ['ownEvents', 'export const c = session.ownEvents\t()\n'],
  ]) {
    const { root, path } = syntheticSource(life, `gate-ws-${call}-`, 'src/new-reader.ts', content)
    const offenders = scanDeprecatedReaders([path], { root })
    assert.equal(offenders.length, 1, `${call} whitespace form must be detected`)
    assert.equal(offenders[0].call, call)
    assert.equal(classifyDeprecatedReaders(offenders, []).unallowed.length, 1)
  }
})

test('a removed Session.events read is still rejected', (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const { path } = syntheticSource(life, 'gate-events-', 'src/legacy.ts', 'export const events = session.events\n')
  const offenders = scanSessionEvents([path])
  assert.equal(offenders.length, 1)
  assert.equal(offenders[0].line, 1)
})

test('the generated Remote session namespace events method is not a removed Session.events read', (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const remote = syntheticSource(life, 'gate-remote-events-', 'src/remote-events.ts',
    'export const read = state.remote.session.events(request, signal)\n')
  assert.deepEqual(scanSessionEvents([remote.path]), [])
  const direct = syntheticSource(life, 'gate-direct-events-', 'src/direct-events.ts',
    'export const read = state.session.events\n')
  assert.equal(scanSessionEvents([direct.path]).length, 1)
})

test('an allowlisted call cannot be swapped for a different call site in the same file', (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  // Same file as an allowance, DIFFERENT expression: a per-file count would
  // excuse it; the file + normalized call-site key must not.
  const allowance = {
    file: 'src/app/example.ts',
    call: 'snapshotEvents',
    site: 'const rawEvents = session.snapshotEvents()',
    why: 'synthetic test allowance',
  }
  const { root, path } = syntheticSource(life, 'gate-swap-', allowance.file, 'export const events = session.snapshotEvents()\n')
  const offenders = scanDeprecatedReaders([path], { root })
  const { unallowed, stale } = classifyDeprecatedReaders(offenders, [allowance])
  assert.equal(unallowed.length, 1, 'a renamed/moved call site must not be excused')
  assert.ok(stale.some(entry => entry.file === allowance.file), 'the original allowance is now stale')
})

test('the exact allowlisted call site is accepted and leaves no stale allowance', (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const allowance = {
    file: 'src/app/example.ts',
    call: 'snapshotEvents',
    site: 'const rawEvents = session.snapshotEvents()',
    why: 'synthetic test allowance',
  }
  const { root, path } = syntheticSource(life, 'gate-allow-', allowance.file, `${allowance.site}\n`)
  const offenders = scanDeprecatedReaders([path], { root })
  const { unallowed, stale } = classifyDeprecatedReaders(offenders, [allowance])
  assert.deepEqual(unallowed, [])
  assert.deepEqual(stale, [])
})

test('the production deprecated-reader allowlist is empty', () => {
  assert.deepEqual(DEPRECATED_READER_ALLOWLIST, [])
})
