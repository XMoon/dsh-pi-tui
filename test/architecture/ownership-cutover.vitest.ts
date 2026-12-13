import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'vitest'
import { compositionSource } from '../support/composition-surface.ts'

const indexSource = compositionSource()
const retirementSource = readFileSync(new URL('../../src/app/direct/owner-retirement.ts', import.meta.url), 'utf8')
const sessionRuntimeSource = readFileSync(new URL('../../src/app/session/runtime.ts', import.meta.url), 'utf8')

function spanOf(source: string, from: string, to: string): string {
  const start = source.indexOf(from)
  const end = source.indexOf(to, start)
  assert.ok(start >= 0 && end > start, `cannot slice "${from}" .. "${to}"`)
  return source.slice(start, end)
}

/** The ONE `createTaskSource({...})` call site's argument object (TS2 §9). */
function taskSourceInjection(source: string): string {
  return spanOf(source, 'const taskSource = createTaskSource({', 'surface.attachTasks({')
}

/**
 * Assert the Task fence's ownership-core injection at its EXACT site: the
 * composition root must hand `createTaskSource` the ownership-core session id
 * and generation as LAZY reads. A whole-composition-surface `includes` cannot
 * stand in for this (seven other legitimate core reads in the facade satisfy
 * it), which is why the mutation test below must fail for a wrong-source or
 * constant injection.
 */
function assertTaskFenceInjection(source: string): void {
  const call = taskSourceInjection(source)
  assert.ok(call.includes('currentSessionId: () => ownership.currentSessionId(),'),
    'the Task fence key must take its session id from the ownership core')
  assert.ok(call.includes('generation: () => ownership.generation(),'),
    'the Task fence key must take its generation from the ownership core')
  assert.ok(source.includes('taskRead: taskSource.taskRead,'),
    'the surface must receive the composed Task read itself')
}


test('the Task fence injection lock rejects a wrong-source or constant injection (mutation)', () => {
  // The lock above is only worth its invariant if a WRONG injection at the exact
  // `createTaskSource({...})` site fails it. Both mutations change only that
  // argument object: the session id falls back to the Direct attachment (which
  // the Remote branch does not have) and the generation becomes a constant
  // (which voids the same-session ownership-rollover key). Everything else —
  // including the seven other legitimate `ownership.currentSessionId()` reads
  // and the whole-key builder in `task-source.ts` — stays byte-identical, so an
  // unscoped lock would keep passing.
  assertTaskFenceInjection(indexSource)
  const call = taskSourceInjection(indexSource)

  const wrongSource = indexSource.replace(
    call,
    call.replace(
      'currentSessionId: () => ownership.currentSessionId(),',
      'currentSessionId: () => agentNow()?.session.id,',
    ),
  )
  assert.notEqual(wrongSource, indexSource, 'the mutation fixture must actually rewrite the injection site')
  assert.throws(() => assertTaskFenceInjection(wrongSource),
    'a Direct-attachment session id injection must fail the Task fence injection lock')

  const constantGeneration = indexSource.replace(
    call,
    call.replace('generation: () => ownership.generation(),', 'generation: () => 0,'),
  )
  assert.notEqual(constantGeneration, indexSource, 'the mutation fixture must actually rewrite the injection site')
  assert.throws(() => assertTaskFenceInjection(constantGeneration),
    'a constant generation injection must fail the Task fence injection lock')
})

test('retirement failures are attributed to the owner that produced them', () => {
  // The runtime logs the CURRENT owner's failures with the owner-derived session
  // id; the Direct adapter logs each PARKED owner's failures with that owner's
  // own session id. The merged summary carries the user warning only, so it can
  // never re-label a parked failure as the current session's.
  const retireBlock = spanOf(sessionRuntimeSource,
    'const retire = async (): Promise<SessionRetirementReport> => {', '      try {')
  assert.ok(retireBlock.includes('const ownerSessionId = deps.owners.sessionId(owner)'),
    'the current owner failure log must use the OWNER-derived session id')
  assert.ok(retireBlock.includes("deps.diag.error('retire phase failed'"), 'the current owner failures are logged here')
  const parkedBlock = retirementSource.slice(
    retirementSource.indexOf('const retireParked = async'),
    retirementSource.indexOf('const park = ('),
  )
  assert.ok(parkedBlock.includes('session: agent.session.id'),
    "each parked owner's failures must carry ITS OWN session id")
  const mergedBlock = spanOf(sessionRuntimeSource, 'const reportRetirement', 'const retireOwnedSession')
  assert.ok(!mergedBlock.includes("diag.error('retire phase failed'"),
    'the merged summary must not re-label failures with the current session')
  assert.ok(mergedBlock.includes("deps.diag.info('retire complete'"), 'the merged summary reports the total count')
})
