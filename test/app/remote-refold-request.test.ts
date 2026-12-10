import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'

test('the composition root folds the reason into the pump option (source lock)', async () => {
  // The chain ingress reason -> sink -> request fold -> pump option is the whole
  // point of the fix; the behavioral half above covers the fold, this lock covers
  // the wiring (the previous revision had a dead `remoteRefoldMeasure` slot that
  // was never assigned, which this asserts cannot come back).
  const bootstrap = readFileSync(new URL('../../src/app/bootstrap.ts', import.meta.url), 'utf8')
  assert.ok(bootstrap.includes('remoteRefoldRequest = requestRemoteRefold(remoteRefoldRequest, reason)'),
    'the request sink folds the ingress reason')
  assert.ok(bootstrap.includes('const measure = remoteRefoldRequest.measure'),
    'the pump reads the folded decision')
  assert.ok(bootstrap.includes('remoteRefoldRequest = IDLE_REMOTE_REFOLD_REQUEST'),
    'the request is consumed (a later unlabelled wakeup measures)')
  assert.ok(bootstrap.includes('rehydrateFromWindow(sessionId, { measure })'),
    'the pump passes the folded decision into the reconcile')
  // The direct history-paging caller must NOT re-fold at all: the official
  // prepend publication drives the ONE serialized pump (with its paging reason),
  // so a direct commit can never race a recovery reconcile.
  const loadOlder = bootstrap.slice(
    bootstrap.indexOf('await remoteSources.presentationReader.loadOlder(sessionId'),
    bootstrap.indexOf('await remoteSources.presentationReader.loadOlder(sessionId') + 400,
  )
  assert.ok(!loadOlder.includes('rehydrateFromWindow'),
    'the loadOlder path leaves the reconcile to the pump')
  assert.ok(!bootstrap.includes('remoteRefoldMeasure'),
    'no dead measure slot may exist beside the request state')
  // The pump's second-level coalescing must keep the reason severity: the ONLY
  // way the pending state changes is the fold, and the decision is captured
  // BEFORE the await so a wakeup during an in-flight reconcile folds fresh.
  const foldSites = bootstrap.split('requestRemoteRefold(remoteRefoldRequest, reason)').length - 1
  assert.equal(foldSites, 1, 'every request folds through the severity-preserving helper')
  const pendingSites = bootstrap.split('remoteRefoldRequest =').length - 1
  assert.equal(pendingSites, 2,
    'the request state is only assigned by the fold and the post-run reset')
  assert.ok(bootstrap.indexOf('const measure = remoteRefoldRequest.measure')
    < bootstrap.indexOf('await presentation.rehydrateFromWindow(sessionId, { measure })'),
    'the decision is consumed BEFORE the reconcile await')
  assert.ok(bootstrap.includes('requestRemoteWindowRefold(id, reason)'),
    'the ingress onWindowRefoldRequired reason reaches the request sink')
})
