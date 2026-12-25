/**
 * Strict codec contract for the lease-aware private descriptors: the exact
 * `clientId`/`leaseId` formats, the optional remote allocate claim token and
 * the remote-only refusal vocabulary. The local/3 codecs stay unchanged.
 *
 * @module @xmoon76/dsh-pi-tui/test/runtime/remote/pi-tui-remote-client-contract
 */

import assert from 'node:assert/strict'
import { test } from 'vitest'
import {
  parsePiTuiRemoteClientId,
  parsePiTuiRemoteLeaseId,
} from '../../../src/runtime/remote/pi-tui-remote-client-contract.ts'
import {
  parseSessionAllocationAllocated,
  parseSessionAllocationRemoteAllocate,
  parseSessionAllocationRemoteAllocated,
  parseSessionAllocationRemoteClaimCut,
  parseSessionAllocationRemoteReserve,
} from '../../../src/runtime/remote/pi-tui-session-allocation-contract.ts'
import {
  parsePresenceRemoteSyncResult,
  parsePresenceSyncResult,
} from '../../../src/runtime/remote/pi-tui-prompt-presence-contract.ts'

const LEASE = '11111111-1111-4111-8111-111111111111'

test('clientId is strict and leaseId is a lowercase uuid', () => {
  assert.equal(parsePiTuiRemoteClientId('client-1_a.b:c'), 'client-1_a.b:c')
  for (const bad of ['', ' ', 'has space', 'a/b', 'a?b', 'x'.repeat(129), 1]) {
    assert.throws(() => parsePiTuiRemoteClientId(bad), TypeError)
  }
  assert.equal(parsePiTuiRemoteLeaseId(LEASE), LEASE)
  for (const bad of ['', 'not-a-uuid', '1-2-3-4-5', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'.toUpperCase()]) {
    assert.throws(() => parsePiTuiRemoteLeaseId(bad), TypeError)
  }
})

test('remote allocation requests never carry a kernel process identity and reject handoff', () => {
  const request = parseSessionAllocationRemoteAllocate({
    kind: 'fresh',
    leaseId: LEASE,
    revision: 1,
    keep: [],
    workspaceId: 'w1',
    sessionId: 's1',
  })
  assert.equal(request.kind, 'fresh')
  assert.equal(request.leaseId, LEASE)
  assert.throws(() => parseSessionAllocationRemoteAllocate({
    kind: 'fresh',
    leaseId: LEASE,
    revision: 1,
    keep: [],
    workspaceId: 'w1',
    sessionId: 's1',
    identity: { platform: 'linux', pid: 1, startTicks: '1', ppid: 0, pgid: 1, sid: 1, state: 'S' },
  }), /unexpected field/u)
  assert.throws(() => parseSessionAllocationRemoteReserve({
    leaseId: LEASE,
    revision: 1,
    keep: [],
    sessionId: 's1',
    handoff: true,
  }), /unexpected field/u)
  assert.throws(() => parseSessionAllocationRemoteClaimCut({
    leaseId: LEASE,
    revision: 1,
    keep: [1, 1],
  }), /duplicate token/u)
})

test('the remote allocate receipt allows an absent claimId while every local receipt still requires it', () => {
  assert.deepEqual(parseSessionAllocationRemoteAllocated({ sessionId: 's1' }), { sessionId: 's1' })
  assert.deepEqual(parseSessionAllocationRemoteAllocated({ sessionId: 's1', claimId: 3, requestedSessionId: 'c1' }), {
    sessionId: 's1',
    claimId: 3,
    requestedSessionId: 'c1',
  })
  assert.throws(() => parseSessionAllocationRemoteAllocated({ sessionId: 's1', extra: true }), /unexpected field/u)
  assert.throws(() => parseSessionAllocationRemoteAllocated({ sessionId: 's1', claimId: 0 }), TypeError)
  assert.throws(() => parseSessionAllocationRemoteAllocated({}), /missing field/u)
  // local/3 allocate receipt unchanged: claimId is mandatory.
  assert.throws(() => parseSessionAllocationAllocated({ sessionId: 's1' }), /missing field/u)
})

test('the remote result refusal vocabulary adds lease-invalid without widening the local/3 codec', () => {
  assert.deepEqual(parsePresenceRemoteSyncResult({ kind: 'refused', reason: 'lease-invalid' }), {
    kind: 'refused',
    reason: 'lease-invalid',
  })
  assert.throws(() => parsePresenceSyncResult({ kind: 'refused', reason: 'lease-invalid' }), /unknown refusal reason/u)
  assert.deepEqual(parsePresenceSyncResult({ kind: 'refused', reason: 'stale-revision' }), {
    kind: 'refused',
    reason: 'stale-revision',
  })
})
