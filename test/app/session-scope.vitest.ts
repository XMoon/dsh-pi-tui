import assert from 'node:assert/strict'
import { test } from 'vitest'
import { createSessionOwnershipCore } from '../../src/app/session/ownership-core.ts'
import { createSessionScopeAuthority } from '../../src/app/session/scope.ts'
import type { SessionOwnerRef } from '../../src/app/session/subject.ts'

// The same composed authorities used by the runner. The backend alone mints
// owner identities; no fake read/write facade supplies a business result.
function ownership() {
  const core = createSessionOwnershipCore({ isSurfaceDisposed: () => false, resetForGeneration: () => {} })
  const scope = createSessionScopeAuthority({
    current: () => {
      const subject = core.captureSubject()
      if (subject === undefined) return { subject, sessionId: undefined, generation: core.generation() }
      const sessionId = core.currentSessionId()
      assert.ok(sessionId !== undefined)
      return { subject, sessionId, generation: core.generation() }
    },
    isSubjectCurrent: subject => core.isSubjectCurrent(subject),
  })
  return { core, scope }
}

test('live scopes pin the exact owner and generation, while draft replacement uses only the owner axis', () => {
  const { core, scope } = ownership()
  const firstOwner = {} as SessionOwnerRef
  core.setCurrentOwner(firstOwner, 'session-a')
  const first = scope.captureLive()!
  const second = scope.captureLive()!
  assert.equal(first.sessionId, 'session-a')
  assert.ok(scope.isCurrent(first))
  assert.ok(scope.isCurrent(second))
  assert.ok(core.isSubjectCurrent(first.subject))
  core.bumpGeneration()
  assert.equal(scope.isCurrent(first), false)
  assert.equal(core.subjectAuthority.ownerReplaced(first.subject), false)
  const bumped = scope.captureLive()!
  assert.ok(scope.isCurrent(bumped))
  // A same-id replacement at the same surface generation is a different
  // owner: the captured subject must refuse, not silently address it.
  core.setCurrentOwner({} as SessionOwnerRef, 'session-a')
  assert.equal(scope.isCurrent(bumped), false)
  assert.equal(core.subjectAuthority.ownerReplaced(bumped.subject), true)
  const replacement = scope.captureLive()!
  assert.ok(scope.isCurrent(replacement))
  core.setCurrentOwner(undefined, undefined)
  assert.equal(scope.isCurrent(replacement), false)
  assert.equal(core.subjectAuthority.ownerReplaced(replacement.subject), false)
})

test('a sessionless capture expires at publication before a bump, or on an ownerless bump', () => {
  const { core, scope } = ownership()
  const empty = scope.capture()
  assert.equal(empty.sessionId, undefined)
  assert.equal(scope.captureLive(), undefined)
  assert.equal(core.captureSubject(), undefined)
  assert.ok(scope.isCurrent(empty))
  core.setCurrentOwner({} as SessionOwnerRef, 'session-a')
  assert.equal(core.generation(), 0)
  assert.equal(scope.isCurrent(empty), false)
  assert.equal(scope.captureLive()?.sessionId, 'session-a')
  core.setCurrentOwner(undefined, undefined)
  const next = scope.capture()
  core.bumpGeneration()
  assert.equal(scope.isCurrent(next), false)
  assert.ok(scope.isCurrent(scope.capture()))
})

test('a scope from a previous runtime cannot authorize a replacement runtime', () => {
  const first = ownership()
  const second = ownership()
  const owner = {} as SessionOwnerRef
  first.core.setCurrentOwner(owner, 'session-a')
  second.core.setCurrentOwner(owner, 'session-a')
  const old = first.scope.capture()
  assert.ok(first.scope.isCurrent(old))
  assert.equal(second.scope.isCurrent(old), false)
  assert.ok(second.scope.isCurrent(second.scope.capture()))
})
