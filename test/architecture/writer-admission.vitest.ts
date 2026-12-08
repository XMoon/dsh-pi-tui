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

test('exit: sessionTransitionPending() is used ONLY by the attachment-intake UX fence', () => {
  const commands = readFileSync(new URL('../../src/commands.ts', import.meta.url), 'utf8')
  // TS1 moved the attachment-intake fence into the artifacts command owner.
  const artifacts = readFileSync(new URL('../../src/tui/commands/artifacts.ts', import.meta.url), 'utf8')
  // The /skill semantic write enters through withWriter: no gate.busy re-check.
  const skill = span(commands, 'const loadSkill = async (', '\n  const replaceSkillCommands = ')
  assert.equal(skill.includes('sessionTransitionPending()'), false,
    'the /skill writer section must not pre-check the transition gate')
  // The only remaining uses are the attachment-intake UX fence (a draft-stage
  // gate, NOT a semantic session write). The fence lives in ONE shared intake
  // that BOTH the leading command and the inline completion route call, so the
  // span is the INTAKE FUNCTION ITSELF — never the route wrappers below it, or
  // an entry fence moved into a wrapper would keep every count intact while the
  // inline route lost it.
  const intake = span(
    artifacts,
    'export async function runAttachmentIntake(',
    '\nexport function createArtifactsCommands(',
  )
  assert.equal(intake.includes('const stageAttachmentCommand = ('), false,
    'the span must not reach the route wrappers')
  assert.equal(intake.includes('const inlineAttachmentStager ='), false,
    'the span must not reach the inline route stager')
  // The two checkpoints are asserted SEPARATELY, not by a total count: a count
  // alone is satisfied by deleting the entry check and duplicating the call
  // inside the helper, which leaves the intake starting IO while a transition
  // is already pending.
  const helperDeclAt = intake.indexOf('const stillCurrent = ')
  assert.ok(helperDeclAt > 0, 'the intake declares the post-read fence helper')
  const entryPrefix = intake.slice(0, helperDeclAt)
  const entryChecks = (entryPrefix.match(/runner\.sessionTransitionPending\(\)/g) ?? []).length
  assert.equal(entryChecks, 1,
    'the intake must refuse BEFORE any read when a transition is already pending')
  // Per-read coverage, checked as CONTROL FLOW inside the intake body:
  //   - a read call must be followed IMMEDIATELY by the currentness guard, i.e.
  //     the next nonblank, non-comment statement, so moving the guard after a
  //     store mutation fails;
  //   - the guard must delegate to the shared post-read fence, so an arbitrary
  //     `if (!x) return` cannot satisfy it.
  // TWO read CALLS cover THREE read paths: `stageImage` performs the one image
  // read and is reached by `/image` directly and by `/attach` when the probe
  // reports an image.
  const helperMatch = /const (\w+) = \(\): boolean => \{/.exec(intake)
  assert.ok(helperMatch !== null, 'the intake declares one post-read fence helper')
  const helperName = helperMatch[1]!
  const helperAt = helperMatch.index
  // The two re-checks must live in the helper's OWN BODY. A neighbourhood search
  // is not enough: moving the transition check out of the helper (but keeping it
  // nearby) leaves the guard call intact while the guard stops checking the
  // transition. So the arrow function's matched braces are resolved exactly.
  // The body starts at the `{` that closes the arrow signature — located by
  // SEARCHING forward from the match, never by arithmetic on the match length.
  const bodyStart = helperAt + helperMatch[0].length - 1
  assert.equal(intake[bodyStart], '{', 'the helper body must start at its opening brace')
  let depth = 0
  let bodyEnd = -1
  for (let index = bodyStart; index < intake.length; index += 1) {
    const char = intake[index]
    if (char === '{') depth += 1
    else if (char === '}') {
      depth -= 1
      if (depth === 0) { bodyEnd = index + 1; break }
    }
  }
  assert.ok(bodyEnd > bodyStart, `the ${helperName}() body must be a balanced function body`)
  const helperBody = intake.slice(bodyStart, bodyEnd)
  assert.ok(/runner\.sessionTransitionPending\(\)/.test(helperBody),
    `the ${helperName}() body must itself re-check the transition gate`)
  assert.ok(/runner\.isSessionScopeCurrent\(/.test(helperBody),
    `the ${helperName}() body must itself re-check the session owner`)
  assert.ok(/target\.seatCurrent\(\)/.test(helperBody),
    `the ${helperName}() body must itself re-check the seat`)
  const reads = Array.from(intake.matchAll(/await (readImageFile|probeAttachment)\([^\n]*\)\n/g))
  assert.equal(reads.length, 2,
    'the intake performs exactly two reads: the shared image read and the probe')
  for (const read of reads) {
    const from = (read.index ?? 0) + read[0].length
    // The FIRST nonblank, non-comment line after the read.
    const nextStatement = intake.slice(from)
      .split('\n')
      .map(line => line.trim())
      .find(line => line !== '' && !line.startsWith('//') && !line.startsWith('/*') && !line.startsWith('*'))
    const guard = new RegExp(`^if \\(!${helperName}\\(\\)\\) return$`)
    assert.ok(nextStatement !== undefined && guard.test(nextStatement),
      `the read ${JSON.stringify(read[0].slice(0, 44))} must be followed immediately by !${helperName}(), got ${JSON.stringify(nextStatement)}`)
  }
  // The lock scans EVERY production source, not just commands.ts (A5b review
  // finding): deriving `all` from the same file as `fenced` made a second
  // caller in any other module invisible. Every occurrence across src/** must
  // be the three fence checks in the artifacts owner plus the ONE interface
  // declaration in src/commands.ts.
  const sites = productionSources().flatMap(({ rel, source }) =>
    Array.from(source.matchAll(/sessionTransitionPending\(\)/g), () => rel),
  )
  assert.deepEqual(
    sites,
    ['src/commands.ts', ...Array.from({ length: entryChecks + 1 }, () => 'src/tui/commands/artifacts.ts')],
    'the artifacts owner holds EXACTLY the entry check plus the helper-body check; the only other site is the interface declaration in src/commands.ts (whole-tree)',
  )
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
