import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'vitest'
import { compositionSource } from '../support/composition-surface.ts'
import { productionSources } from '../support/owner-modules.ts'

function span(source: string, start: string, end: string): string {
  const from = source.indexOf(start)
  assert.ok(from >= 0, `span start not found: ${start}`)
  const to = source.indexOf(end, from + start.length)
  assert.ok(to > from, `span end not found: ${end}`)
  return source.slice(from, to)
}

test('transitionPending remains an intake-only command fence, not writer admission', () => {
  const sites = productionSources()
    .filter(({ source }) => /sessionTransitionPending\(\)/u.test(source))
    .map(({ rel }) => rel)
  assert.deepEqual(sites, ['src/commands.ts', 'src/tui/commands/artifacts.ts'])
})

test('exit: SessionRuntime is the SOLE operation-barrier writer admission owner', () => {
  const offenders = productionSources()
    .filter(({ rel }) => rel !== 'src/app/session/runtime.ts')
    .filter(({ source }) => source.includes('.barrier.runWriter('))
    .map(({ rel }) => rel)
  assert.deepEqual(offenders, [],
    'only SessionRuntime.withWriter may call the operation barrier, across all production source extensions')
})

test('exit: SessionRuntime is the SOLE operation-barrier CONTROL admission owner', () => {
  // `runControl` is the ONE narrow Stop bypass around the transition freeze.
  // Only the session runtime may call it; a UI/submission module reaching the
  // barrier directly would turn it into a general writer bypass.
  const offenders = productionSources()
    .filter(({ rel }) => rel !== 'src/app/session/runtime.ts')
    .filter(({ source }) => source.includes('.barrier.runControl('))
    .map(({ rel }) => rel)
  assert.deepEqual(offenders, [],
    'only SessionRuntime.withControl/interrupt may call the barrier control hook, across all production source extensions')
})

test('no production fence carries the transition gate into an admitted writer', () => {
  // The transition gate may gate a writer that has NOT yet been admitted, but
  // once a writer holds the barrier the gate must WAIT for the whole writer.
  // Re-reading `gate.busy` inside an admitted writer's fence truncates it.
  const index = compositionSource()
  const runtime = readFileSync(new URL('../../src/app/submission/runtime.ts', import.meta.url), 'utf8')
  for (const [file, source] of [['the composition surface', index], ['../../src/app/submission/runtime.ts', runtime]] as const) {
    assert.equal(/fence:\s*\(\)\s*=>[^\n]*gate\.busy/u.test(source), false,
      `${file}: an admitted writer's fence must never read the transition gate`)
  }
  // The main steer and the shell submit share the SURFACE-lifetime-only fence
  // (after A3-4 they live in the submission runtime's deps hooks).
  assert.equal((runtime.match(/fence: \(\) => deps\.isDisposed\(\)/gu) ?? []).length, 2,
    'the main steer and the shell submit keep the surface-lifetime fence')
  // The child-viewer steer is a DIFFERENT ownership axis: the viewer
  // generation, never the session transition gate. A5b-5 moved the event
  // adapter into its owner, so the positive anchor follows it there.
  const eventsOwner = readFileSync(new URL('../../src/app/surface/application-events.ts', import.meta.url), 'utf8')
  assert.ok(eventsOwner.includes('fence: () => deps.lifecycle.isCleanedUp() || app.getViewerGeneration() !== childViewerGeneration,'),
    'the child-viewer steer keeps its own viewer-generation axis')
  // The pull-back's delayed-representation reconciliation still reads the
  // queued transition + the frozen barrier together. A5b-4 moved the pull-back
  // body into the submission controller owner, so the composition root now
  // supplies the narrow `transitionPending` capability the owner reads.
  assert.ok(index.includes('transitionPending: () => ownership.gate.pending || ownership.barrier.inTransition,'),
    'the pull-back transition reconciliation is untouched')
  // ...and the OWNER must actually CONSUME that capability at its pull-back
  // reconciliation: a root-only injection assertion would keep passing if the
  // owner stopped reading it (A5b-4 review finding).
  const controller = readFileSync(new URL('../../src/app/submission/controller.ts', import.meta.url), 'utf8')
  const pullBackAt = controller.indexOf('isTransitionPending: () => deps.ownership.transitionPending(),')
  assert.ok(pullBackAt > 0,
    'the submission controller must consume the injected transition-pending capability in its pull-back reconciliation')
})

test('the transition gate has exactly TWO production readers, each with ONE admission role', () => {
  const runtime = readFileSync(new URL('../../src/app/submission/runtime.ts', import.meta.url), 'utf8')
  // The gate has exactly TWO production readers across ALL of `src/**` (not
  // just the composition surface), with DISTINCT responsibilities:
  //   1. the attachment-intake UX fence (`transition.pending`, consumed by
  //      `sessionTransitionPending`), and
  //   2. the M6-1 F8 session-policy READ-admission fence (`canStartRead`): a
  //      revocation repaint inside an owner-commit callback must not reach a
  //      Host projection read.
  // Reading only the composition surface made a second reader in an unlisted
  // module invisible. The HostCommand quick fence was removed;
  // `SessionRuntime.withWriter` remains the sole writer-admission authority —
  // neither reader grants or refuses a WRITE.
  const readers = productionSources()
    .flatMap(({ rel, source }) => Array.from(source.matchAll(/ownership\.gate\.busy/g), () => rel))
  assert.deepEqual(readers, ['src/app/bootstrap.ts', 'src/app/bootstrap.ts'],
    'the transition gate may be read only by the two sanctioned fences in src/app/bootstrap.ts')
  const bootstrap = readFileSync(new URL('../../src/app/bootstrap.ts', import.meta.url), 'utf8')
  assert.ok(bootstrap.includes('pending: () => ownership.gate.busy,'),
    'the attachment-intake UX fence keeps its gate read')
  assert.ok(bootstrap.includes('canStartRead: () => !ownership.gate.busy,'),
    'the F8 policy read-admission fence is the only OTHER gate read')
  assert.equal(runtime.includes('isTransitionBusy'), false,
    'app/submission must not read the transition gate')
  const command = runtime.slice(
    runtime.indexOf('export function executeHostCommandSubmission'),
    runtime.indexOf("runOwned('command execution'"),
  )
  assert.equal(command.includes('isTransitionBusy'), false,
    'the command dispatch no longer pre-checks the transition gate')
})
