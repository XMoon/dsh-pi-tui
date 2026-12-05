import assert from 'node:assert/strict'
import test from 'node:test'
import { createWorkspaceNextIntentOwner } from '../../src/app/session/workspace-next-intent.ts'

test('an unselected owner has NO capture and no Host-resolvable intent', () => {
  const owner = createWorkspaceNextIntentOwner(undefined)
  assert.equal(owner.capture(), undefined, 'unselected never fabricates a Host request')
  const snapshot = owner.snapshot()
  assert.equal(snapshot.status, 'unselected')
  assert.equal(snapshot.intent, undefined)
  assert.equal(snapshot.workspaceId, undefined)
  assert.equal(snapshot.provenance, undefined)
})

test('a failed initial Host path preflight is visible without changing the create proposal', () => {
  const owner = createWorkspaceNextIntentOwner('/launch')
  const create = owner.capture()
  assert.ok(create !== undefined)
  owner.rejectCreateResolution(create, 'Host cannot use the launch directory')
  assert.deepEqual(owner.capture()?.intent, { kind: 'host-path', path: '/launch' })
  assert.equal(owner.snapshot().status, 'rejected')
  assert.equal(owner.snapshot().displayPath, '/launch')
  assert.equal(owner.snapshot().error, 'Host cannot use the launch directory')
  assert.ok(owner.capture()?.isCurrent(), 'a retried first submission can resolve the same proposal again')
})

test('a verified Workspace intent remains a create proposal until the Host resolves it again', () => {
  const owner = createWorkspaceNextIntentOwner('/launch')
  owner.setResolvedWorkspace('workspace-a', '/host/canonical')

  const capture = owner.capture()
  assert.deepEqual(capture?.intent, { kind: 'workspace-id', workspaceId: 'workspace-a' })
  assert.equal(owner.snapshot().displayPath, '/host/canonical')
  assert.equal(owner.snapshot().provenance, 'manual', 'a picker choice is an explicit user decision')

  const next = owner.capture()
  assert.deepEqual(next?.intent, { kind: 'workspace-id', workspaceId: 'workspace-a' })
  assert.ok(next?.isCurrent())
})

test('path verification fences in-flight creates without replacing the last confirmed create intent', () => {
  const owner = createWorkspaceNextIntentOwner('/launch')
  owner.setResolvedWorkspace('workspace-a', '/host/a')
  const submit = owner.capture()
  const verification = owner.beginPathVerification('/client/new')

  assert.equal(submit?.isCurrent(), true, 'starting a path check does not cancel an already admitted create')
  assert.deepEqual(verification.intent, { kind: 'host-path', path: '/client/new' }, 'Host resolution checks the new candidate')
  assert.deepEqual(owner.capture()?.intent, { kind: 'workspace-id', workspaceId: 'workspace-a' }, 'the active create target remains the last Host-confirmed Workspace')

  owner.rejectPathVerification(verification, 'unavailable on Host')
  assert.deepEqual(owner.capture()?.intent, { kind: 'workspace-id', workspaceId: 'workspace-a' })
  assert.equal(owner.snapshot().status, 'rejected')
  assert.equal(owner.snapshot().displayPath, '/client/new')
})

test('a newer directory intent fences an older path verification and create settlement', () => {
  const owner = createWorkspaceNextIntentOwner('/launch')
  const verification = owner.beginPathVerification()
  const createdIntent = owner.capture()
  assert.ok(createdIntent !== undefined)

  owner.setResolvedWorkspace('workspace-b', '/host/b')
  assert.equal(owner.commitVerifiedPath(verification, 'workspace-a', '/host/a'), undefined)
  owner.consumeAfterCommittedCreate(createdIntent)

  assert.deepEqual(owner.capture()?.intent, { kind: 'workspace-id', workspaceId: 'workspace-b' })
  assert.equal(owner.snapshot().displayPath, '/host/b')
})

test('a rejected path verification preserves the prior create intent and exposes its reason', () => {
  const owner = createWorkspaceNextIntentOwner('/launch')
  owner.setResolvedWorkspace('workspace-a', '/host/a')
  const verification = owner.beginPathVerification()
  owner.rejectPathVerification(verification, 'Directory unavailable on Host')

  assert.deepEqual(owner.capture()?.intent, { kind: 'workspace-id', workspaceId: 'workspace-a' })
  assert.equal(owner.snapshot().status, 'rejected')
  assert.equal(owner.snapshot().error, 'Directory unavailable on Host')
})

test('a committed launch-cwd create resets to the launch proposal', () => {
  const owner = createWorkspaceNextIntentOwner('/launch')
  const capture = owner.capture()
  assert.ok(capture !== undefined)

  owner.consumeAfterCommittedCreate(capture)

  assert.deepEqual(owner.capture()?.intent, { kind: 'host-path', path: '/launch' })
  assert.equal(owner.snapshot().status, 'proposed')
  assert.equal(owner.snapshot().displayPath, '/launch')
  assert.equal(owner.snapshot().provenance, 'launch')
})

test('a committed create keeps an explicit user Workspace selection (no silent cwd reset)', () => {
  const owner = createWorkspaceNextIntentOwner(undefined)
  owner.setResolvedWorkspace('workspace-a', '/host/a')
  const capture = owner.capture()
  assert.ok(capture !== undefined)

  owner.consumeAfterCommittedCreate(capture)

  assert.deepEqual(owner.capture()?.intent, { kind: 'workspace-id', workspaceId: 'workspace-a' },
    'the explicit choice persists across the Client next sessionless create')
  assert.equal(owner.snapshot().status, 'confirmed')
  assert.equal(owner.snapshot().provenance, 'manual')
})

test('a committed create consumes the ONE-SHOT auto proposal back to unselected', () => {
  const owner = createWorkspaceNextIntentOwner('/client/cwd', 'auto')
  const verification = owner.beginPathVerification()
  assert.equal(owner.snapshot().provenance, 'auto', 'verifying the current proposal preserves its provenance')
  const committed = owner.commitVerifiedPath(verification, 'workspace-auto', '/host/cwd')
  assert.ok(committed !== undefined)

  owner.consumeAfterCommittedCreate(committed)

  assert.equal(owner.capture(), undefined, 'the one-shot auto adoption never becomes an assumed selection')
  assert.equal(owner.snapshot().status, 'unselected')
})

test('a one-shot auto candidate can be released back to unselected without a Host call', () => {
  const owner = createWorkspaceNextIntentOwner('/client/cwd', 'auto')
  owner.resetToLaunchCwd()
  assert.equal(owner.capture(), undefined)
  assert.equal(owner.snapshot().status, 'unselected')
})

test('the revision is monotonic across A→B→A so a stale A answer is distinguishable', () => {
  const owner = createWorkspaceNextIntentOwner(undefined)
  owner.setResolvedWorkspace('workspace-a', '/host/a')
  const firstA = owner.capture()
  assert.ok(firstA !== undefined)
  owner.setResolvedWorkspace('workspace-b', '/host/b')
  owner.setResolvedWorkspace('workspace-a', '/host/a')
  const secondA = owner.capture()
  assert.ok(secondA !== undefined)

  assert.equal(firstA.intent.kind, secondA.intent.kind)
  assert.ok(secondA.revision > firstA.revision, 'the same WorkspaceId returns under a newer revision')
  assert.equal(firstA.isCurrent(), false, 'the first A capture is fenced')
  assert.equal(secondA.isCurrent(), true)
})

test('a subscription observes committed intent changes, including same-revision verification states', () => {
  const owner = createWorkspaceNextIntentOwner('/launch')
  const seen: Array<{ status: string; revision: number; workspaceId?: string }> = []
  const seenIds: string[] = []
  const unsubscribe = owner.subscribe((snapshot) => {
    seen.push({ status: snapshot.status, revision: snapshot.revision, ...(snapshot.workspaceId === undefined ? {} : { workspaceId: snapshot.workspaceId }) })
    seenIds.push(`${snapshot.status}:${String(snapshot.revision)}`)
  })
  assert.equal(seen.length, 0, 'the initial subscription is silent; the caller reads snapshot() itself')

  owner.setResolvedWorkspace('workspace-a', '/host/a')
  assert.deepEqual(seen.at(-1), { status: 'confirmed', revision: 1, workspaceId: 'workspace-a' })

  const verification = owner.beginPathVerification('/client/candidate')
  assert.deepEqual(seen.at(-1), { status: 'verifying', revision: 1, workspaceId: 'workspace-a' },
    'the same revision still publishes the transient verification state')
  assert.equal(owner.capture()?.isCurrent(), true, 'starting a verification does not replace the confirmed create target')

  owner.rejectPathVerification(verification, 'candidate rejected')
  assert.deepEqual(seen.at(-1), { status: 'rejected', revision: 1, workspaceId: 'workspace-a' })
  assert.deepEqual(owner.capture()?.intent, { kind: 'workspace-id', workspaceId: 'workspace-a' })

  const beforeReset = seen.length
  owner.resetToLaunchCwd()
  assert.ok(seen.length > beforeReset, 'a real reset publishes its new proposal')
  assert.equal(seen.at(-1)?.status, 'proposed')
  assert.equal(seen.at(-1)?.revision, 2)
  assert.deepEqual(seenIds, [...new Set(seenIds)], 'each committed transition is published once')

  unsubscribe()
  const afterUnsubscribe = seen.length
  owner.setResolvedWorkspace('workspace-b', '/host/b')
  assert.equal(seen.length, afterUnsubscribe, 'an unsubscribed listener receives nothing')
})

test('a listener that unsubscribes during publication does not stop the remaining listeners', () => {
  const owner = createWorkspaceNextIntentOwner(undefined)
  let first = 0
  let second = 0
  const offFirst = owner.subscribe(() => {
    first += 1
    offFirst()
  })
  owner.subscribe(() => { second += 1 })
  owner.setResolvedWorkspace('workspace-a', '/host/a')
  assert.equal(first, 1)
  assert.equal(second, 1)
})

test('disposing the owner invalidates every capture', () => {
  const owner = createWorkspaceNextIntentOwner('/launch')
  const capture = owner.capture()
  assert.ok(capture !== undefined)
  owner.dispose()

  assert.equal(capture.isCurrent(), false)
})

// ── SB-5: a really removed registered Workspace revokes the create authority ──

test('removing the confirmed Workspace revokes its create capture and never falls back to the launch proposal', () => {
  const owner = createWorkspaceNextIntentOwner('/launch')
  owner.setResolvedWorkspace('workspace-b', '/host/b')
  const before = owner.capture()
  assert.ok(before !== undefined)

  owner.revokeRemovedWorkspace('workspace-b')

  assert.equal(owner.capture(), undefined, 'the removed registration is no longer a legal Host target')
  assert.equal(before.isCurrent(), false, 'the capture taken before the removal is fenced')
  const snapshot = owner.snapshot()
  assert.equal(snapshot.status, 'unselected')
  assert.equal(snapshot.intent, undefined)
  assert.equal(snapshot.workspaceId, undefined)
  assert.equal(snapshot.provenance, undefined)
  assert.equal(snapshot.displayPath, undefined, 'no launch-cwd proposal is revived by a removal')
  assert.equal(snapshot.error, undefined, 'a removal is not a rejection')
})

test('removing another Workspace leaves the confirmed selection and its capture current', () => {
  const owner = createWorkspaceNextIntentOwner('/launch')
  owner.setResolvedWorkspace('workspace-b', '/host/b')
  const capture = owner.capture()
  assert.ok(capture !== undefined)

  owner.revokeRemovedWorkspace('workspace-other')

  assert.deepEqual(owner.capture()?.intent, { kind: 'workspace-id', workspaceId: 'workspace-b' })
  assert.equal(capture.isCurrent(), true, 'an unrelated removal never stale the selection')
  assert.equal(owner.snapshot().status, 'confirmed')
})

test('removing the confirmed Workspace while another path verifies keeps that verification alive and current', () => {
  const owner = createWorkspaceNextIntentOwner('/launch')
  owner.setResolvedWorkspace('workspace-b', '/host/b')
  const verification = owner.beginPathVerification('/host/c')

  owner.revokeRemovedWorkspace('workspace-b')

  assert.equal(verification.isCurrent(), true, 'revoking the create authority does not cancel an independent verification')
  assert.equal(owner.snapshot().status, 'verifying')
  assert.equal(owner.snapshot().displayPath, '/host/c')
  assert.equal(owner.capture(), undefined, 'the owner has no usable create intent meanwhile')

  const committed = owner.commitVerifiedPath(verification, 'workspace-c', '/host/canonical-c')
  assert.ok(committed !== undefined, 'C success on its still-current token commits the exact new id')
  assert.deepEqual(committed.intent, { kind: 'workspace-id', workspaceId: 'workspace-c' })
  assert.equal(owner.snapshot().provenance, 'manual')
  assert.equal(committed.revision > 0, true)
})

test('a failed verification after the confirmed Workspace was removed leaves the owner unselected and never restores it', () => {
  const owner = createWorkspaceNextIntentOwner('/launch')
  owner.setResolvedWorkspace('workspace-b', '/host/b')
  const verification = owner.beginPathVerification('/host/c')
  owner.revokeRemovedWorkspace('workspace-b')

  owner.rejectPathVerification(verification, 'Directory unavailable on Host')

  const snapshot = owner.snapshot()
  assert.equal(snapshot.status, 'rejected', 'the real failure stays visible')
  assert.equal(snapshot.intent, undefined, 'no target means nothing to create in')
  assert.equal(owner.capture(), undefined)
  assert.equal(snapshot.workspaceId, undefined, 'the removed B is never restored')
  assert.equal(snapshot.error, 'Directory unavailable on Host')
  assert.equal(verification.isCurrent(), false, 'the rejection terminates the verification')
})

test('a newer selection supersedes the older verification and its late commit is inert', () => {
  const owner = createWorkspaceNextIntentOwner('/launch')
  owner.setResolvedWorkspace('workspace-b', '/host/b')
  const verification = owner.beginPathVerification('/host/c')
  owner.revokeRemovedWorkspace('workspace-b')
  owner.setResolvedWorkspace('workspace-d', '/host/d')

  assert.equal(verification.isCurrent(), false, 'D makes the C token stale')
  assert.equal(owner.commitVerifiedPath(verification, 'workspace-c', '/host/c'), undefined)
  assert.deepEqual(owner.capture()?.intent, { kind: 'workspace-id', workspaceId: 'workspace-d' }, 'the late C result does not touch D')
})

test('a Workspace really removed before its late resolve reply cannot be revived as the next-create authority', () => {
  const owner = createWorkspaceNextIntentOwner('/launch')
  const verification = owner.beginPathVerification()
  // The removal lands while the launch path's Host-issued id is still unknown.
  owner.revokeRemovedWorkspace('workspace-c')

  assert.equal(verification.isCurrent(), true, 'the verification itself is not cancelled')
  const committed = owner.commitVerifiedPath(verification, 'workspace-c', '/host/canonical-c')
  assert.equal(committed, undefined, 'the deleted registration never becomes the create authority')
  const snapshot = owner.snapshot()
  assert.equal(snapshot.workspaceId, undefined, 'no confirmed id was adopted')
  assert.notEqual(snapshot.status, 'confirmed')
  // The unregistered launch-path PROPOSAL is a different authority: the
  // removal of an id it never knew does not clear it (no cwd guess).
  assert.deepEqual(owner.capture()?.intent, { kind: 'host-path', path: '/launch' })
})

test('a removal recorded for one verification does not leak into a later verification of the same path', () => {
  const owner = createWorkspaceNextIntentOwner('/launch')
  const first = owner.beginPathVerification('/host/c')
  owner.revokeRemovedWorkspace('workspace-c')
  owner.rejectPathVerification(first, 'first attempt refused')

  // A NEW explicit verification of the same directory is a new operation.
  const again = owner.beginPathVerification('/host/c')
  const committed = owner.commitVerifiedPath(again, 'workspace-c', '/host/canonical-c')
  assert.ok(committed !== undefined, 'a fresh Host-issued registration of the same directory is a legal target')
  assert.deepEqual(committed.intent, { kind: 'workspace-id', workspaceId: 'workspace-c' })
})

test('a plain Host-path proposal is never cleared by a removal guessed from its path', () => {
  const owner = createWorkspaceNextIntentOwner('/launch')
  const before = owner.capture()
  assert.ok(before !== undefined)

  owner.revokeRemovedWorkspace('/launch')

  assert.deepEqual(owner.capture()?.intent, { kind: 'host-path', path: '/launch' }, 'an unregistered proposal has no Workspace id to revoke')
  assert.equal(before.isCurrent(), true)
})
