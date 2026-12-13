/**
 * The process-group ownership contract the two wrappers depend on.
 *
 * These cases use the REAL shape both wrappers own: a group leader that dies
 * on the forwarded signal, and a descendant that ignores it. They cover the
 * probe a normally-finishing wrapper uses, the bounded escalation, and the
 * identity rules that decide whether an escalation may be sent at all.
 *
 * @module test/tooling/owned-process-group.vitest
 */

import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import { existsSync, readFileSync } from 'node:fs'
import { once } from 'node:events'
import { syncBuiltinESMExports } from 'node:module'
import { join } from 'node:path'
import { test, beforeAll, afterAll } from 'vitest'
import { fileURLToPath } from 'node:url'
import { testLifecycle } from '../support/temp-lifecycle.ts'
import {
  isExecuting, killStillExecuting, readPidRecords, waitForNoExecuting, waitForPidRecords,
} from '../support/pid-records.ts'
import { waitForFileLine } from '../support/wait-for-file.ts'
import { stopOwnedGroup } from '../../scripts/lib/owned-process-group.mjs'
import { listKernelGroupMembers, readKernelProcess, sameKernelProcess } from '../../src/runtime/native-process/identity.ts'
import { installDarwinKoffiFixture } from '../support/darwin-koffi-fixture.ts'

let disposeFixture
afterAll(async () => { await disposeFixture?.() })
beforeAll(() => {
  installDarwinKoffiFixture({ after: cleanup => { disposeFixture = cleanup } })
})

const HOLDER = fileURLToPath(new URL('../fixtures/signal-tree/holder.mjs', import.meta.url))
const POSIX_ONLY = process.platform === 'win32' ? 'process groups are POSIX-only' : false
// The escalation proof comes from the shared kernel-identity seam, so the real
// cases run on every supported POSIX kernel (Linux /proc and Darwin libproc).

/** The production identity seam, injectable in the same shape the module uses. */
const REAL_IDENTITY = Object.freeze({
  read: readKernelProcess,
  listGroupMembers: listKernelGroupMembers,
  same: sameKernelProcess,
})

/** One scripted leader observation (a structurally valid Linux identity: the
 * runners never interpret the platform, they only compare identities). */
function scriptedLeader(pid, startTicks, ppid = process.pid, pgid = pid) {
  return { kind: 'alive', identity: { platform: 'linux', pid, startTicks, ppid, pgid, sid: pgid, state: 'S' } }
}

/** Whether `promise` settles within `deadlineMs`; the timer never outlives the wait. */
async function settlesWithin(promise, deadlineMs) {
  let timer
  const timedOut = new Promise((resolve) => { timer = setTimeout(() => resolve(false), deadlineMs) })
  const result = await Promise.race([promise.then(() => true), timedOut])
  clearTimeout(timer)
  return result
}

/**
 * Start the signal-tree fixture and register its test-owned cleanup BEFORE the
 * first wait. Returns the owned pieces plus the SAME idempotent cleanup that
 * `life.defer` runs at teardown, so a case can invoke it deliberately.
 */
function startFixture(t, prefix) {
  const life = testLifecycle({ after: t.onTestFinished })
  const dir = life.tempDir(prefix)
  const marker = join(dir, 'evidence.log')
  const pidsFile = join(dir, 'pids.log')
  const child = spawn(process.execPath, [HOLDER], {
    env: { ...process.env, PROBE_MARKER: marker },
    stdio: 'ignore',
    // The leader must lead its OWN group, exactly as the wrappers spawn it.
    detached: true,
  })
  const exited = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })))
  let cleanedUp = false
  /**
   * Last-resort test-owned teardown. The launcher is stopped FIRST and awaited,
   * so it cannot spawn another descendant while identities are collected; only
   * then are the descendants killed by their own records. The numeric negative
   * PGID is NEVER signalled — the production module forbids that without
   * ownership proof, and this fixture's one leader and one descendant are
   * individually identified.
   *
   * A record that has not been published yet is NOT proof that nothing started.
   * `holder.mjs` writes `holder <pid> ready` BEFORE spawning and
   * `descendant <pid>` immediately AFTER: a non-empty marker without a
   * descendant announcement means the launcher may have stopped inside that
   * window, and an announced descendant without a record means its identity is
   * not provable yet. Both states fail loudly instead of claiming a clean
   * teardown. Idempotent, because `onTestFinished` invokes it again after a case ran it
   * on purpose.
   */
  const cleanUp = async () => {
    if (cleanedUp) return
    cleanedUp = true
    const problems = []
    try { child.kill('SIGKILL') } catch { /* already gone */ }
    if (!await settlesWithin(exited, 5_000)) {
      problems.push(`the group leader did not reach exit (pid=${child.pid ?? 'not-spawned'})`)
    }
    const markerText = existsSync(marker) ? readFileSync(marker, 'utf8') : ''
    const announcedMatch = /^descendant (\d+)$/mu.exec(markerText)
    const announced = announcedMatch === null ? undefined : Number(announcedMatch[1])
    let records = readPidRecords(pidsFile)
    if (announced !== undefined && !records.some((record) => record.kind === 'descendant' && record.pid === announced)) {
      // The fixture announced a descendant whose identity record has not been
      // published yet: wait for THAT record (the file content is the authority),
      // then stop it like any other recorded descendant.
      try {
        await waitForFileLine(pidsFile, new RegExp(`^descendant ${announced} \\S+$`, 'u'), 10_000)
      } catch (error) {
        problems.push(`the announced descendant ${announced} never published its identity: ${error.message}`)
      }
      records = readPidRecords(pidsFile)
    }
    if (announced === undefined && markerText !== '') {
      // The marker proves the fixture STARTED, but no descendant was announced:
      // the leader may have been stopped inside the spawn -> announcement
      // window. A descendant that DID start publishes its own identity record;
      // wait for that (the file content is the authority) and stop it. When no
      // identity ever arrives the state is unprovable and fails loudly — never
      // a guessed PID/PGID.
      try {
        await waitForFileLine(pidsFile, /^descendant \d+ \S+$/u, 10_000)
      } catch (error) {
        problems.push(`the fixture started but no descendant identity was published: ${error.message}`)
      }
      records = readPidRecords(pidsFile)
    }
    killStillExecuting(records)
    const survivors = await waitForNoExecuting(records, 5_000)
    if (survivors.length > 0) {
      problems.push(`the test-owned fixture cleanup left recorded helpers executing: ${JSON.stringify(survivors)}`)
    }
    if (problems.length > 0) throw new Error(problems.join('; '))
  }
  life.defer(cleanUp)
  return { marker, pidsFile, child, exited, cleanUp }
}

/**
 * Start one owned group and wait until its descendant announced readiness: the
 * leader dies on the forwarded signal, and the descendant it started ignores it.
 */
async function startOwnedGroup(t, prefix) {
  const fixture = startFixture(t, prefix)
  await waitForFileLine(fixture.marker, /ready tmpdir=/u, 20_000)
  // The descendant records its own identity BEFORE that readiness line, so the
  // record — not a start time read after the fact — is the identity teardown
  // and the assertions compare.
  const descendant = readPidRecords(fixture.pidsFile).find((record) => record.kind === 'descendant')
  assert.ok(descendant !== undefined,
    `the descendant recorded its own identity before readiness: ${JSON.stringify(readPidRecords(fixture.pidsFile))}`)
  return { ...fixture, descendant }
}

test('an unverifiable group is not escalated: the survivor is reported, never killed', { timeout: 30_000 }, async (t) => {
  if (POSIX_ONLY) t.skip(POSIX_ONLY)
  const { child, descendant, exited } = await startOwnedGroup(t, 'owned-group-unverifiable-')
  const settled = await stopOwnedGroup(child, 'SIGTERM', {
    graceMs: 300,
    settleMs: 300,
    // A reader that cannot produce a verifiable identity cannot prove the
    // numeric pgid still names OUR group, so the escalation must fail closed.
    kernelIdentity: { ...REAL_IDENTITY, read: () => ({ kind: 'unknown', code: 'READ_FAILED' }) },
  })
  assert.equal(settled, false)
  await exited
  assert.equal(isExecuting(descendant), true, 'an unproven group must never receive SIGKILL')
})

test('a free leader slot without a surviving ownership witness is not escalated', { timeout: 30_000 }, async (t) => {
  if (POSIX_ONLY) t.skip(POSIX_ONLY)
  const { child, descendant, exited } = await startOwnedGroup(t, 'owned-group-no-witness-')
  // The reviewer's shape: the leader identity was readable at signal time, and
  // it is gone by escalation time. With no recorded witness the numeric pgid
  // proves nothing, so the escalation must not be sent.
  let leaderReads = 0
  const settled = await stopOwnedGroup(child, 'SIGTERM', {
    graceMs: 300,
    settleMs: 300,
    kernelIdentity: {
      ...REAL_IDENTITY,
      read: (pid) => (pid === child.pid
        ? (leaderReads++ === 0 ? scriptedLeader(pid, 'ours', process.pid, child.pid) : { kind: 'gone' })
        : REAL_IDENTITY.read(pid)),
      listGroupMembers: () => [],
    },
  })
  assert.equal(settled, false)
  await exited
  assert.equal(isExecuting(descendant), true, 'an unproven group must never receive SIGKILL')
})

test('a witness whose pid was reused is not ownership', { timeout: 30_000 }, async (t) => {
  if (POSIX_ONLY) t.skip(POSIX_ONLY)
  const { child, descendant, exited } = await startOwnedGroup(t, 'owned-group-reused-witness-')
  let leaderReads = 0
  const settled = await stopOwnedGroup(child, 'SIGTERM', {
    graceMs: 300,
    settleMs: 300,
    kernelIdentity: {
      ...REAL_IDENTITY,
      read: (pid) => {
        if (pid === child.pid) {
          return leaderReads++ === 0 ? scriptedLeader(pid, 'ours', process.pid, child.pid) : { kind: 'gone' }
        }
        // Same pid, DIFFERENT starttime: a recycled process, not our witness.
        if (pid === descendant.pid) return scriptedLeader(pid, 'not-this-process', 1, child.pid)
        return REAL_IDENTITY.read(pid)
      },
      listGroupMembers: () => [scriptedLeader(descendant.pid, 'ours', 1, child.pid)],
    },
  })
  assert.equal(settled, false)
  await exited
  assert.equal(isExecuting(descendant), true, 'a recycled pid must never authorize SIGKILL')
})

test('a witness outside the group or session is not ownership', { timeout: 30_000 }, async (t) => {
  if (POSIX_ONLY) t.skip(POSIX_ONLY)
  const { child, descendant, exited } = await startOwnedGroup(t, 'owned-group-wrong-group-')
  const ourIdentity = readKernelProcess(process.pid)
  assert.equal(ourIdentity.kind, 'alive', 'the test process must have a verifiable identity')
  let leaderReads = 0
  const settled = await stopOwnedGroup(child, 'SIGTERM', {
    graceMs: 300,
    settleMs: 300,
    kernelIdentity: {
      ...REAL_IDENTITY,
      read: (pid) => (pid === child.pid
        ? (leaderReads++ === 0 ? scriptedLeader(pid, 'ours', process.pid, child.pid) : { kind: 'gone' })
        : REAL_IDENTITY.read(pid)),
      // This process IS running, but it is not a member of the wrapper's group
      // or session: a live process is not a witness.
      listGroupMembers: () => [ourIdentity],
    },
  })
  assert.equal(settled, false)
  await exited
  assert.equal(isExecuting(descendant), true, 'an unrelated witness must never authorize SIGKILL')
})

test('a recorded witness proves the group after the leader was reaped and the escalation runs', { timeout: 30_000 }, async (t) => {
  if (POSIX_ONLY) t.skip(POSIX_ONLY)
  const { child, descendant, exited } = await startOwnedGroup(t, 'owned-group-witness-')
  // Force the leader-lost branch: the leader identity is 'ours' at signal time
  // and gone at escalation time. The recorded witness is the descendant itself,
  // so ownership is proven and the escalation must run.
  const witness = readKernelProcess(descendant.pid)
  assert.equal(witness.kind, 'alive', 'the descendant must have a verifiable identity')
  let leaderReads = 0
  const settled = await stopOwnedGroup(child, 'SIGTERM', {
    graceMs: 300,
    settleMs: 2_000,
    kernelIdentity: {
      ...REAL_IDENTITY,
      read: (pid) => (pid === child.pid
        ? (leaderReads++ === 0 ? scriptedLeader(pid, 'ours', process.pid, child.pid) : { kind: 'gone' })
        : REAL_IDENTITY.read(pid)),
      listGroupMembers: () => [witness],
    },
  })
  assert.equal(settled, true)
  await exited
  const survivors = await waitForNoExecuting([descendant], 5_000)
  assert.deepEqual(survivors, [], `a verified witness authorizes the SIGKILL escalation: ${JSON.stringify(survivors)}`)
})

test('a process disappearing during the group scan does not invalidate a verified witness', { timeout: 30_000 }, async (t) => {
  if (process.platform !== 'linux') t.skip('the /proc read race is Linux-only')
  const { child, descendant } = await startOwnedGroup(t, 'owned-group-proc-exit-')
  // An unrelated process exits between enumeration/open and read. Keep its
  // already-open stat fd to reproduce the kernel's ESRCH deterministically.
  const unrelated = spawn(process.execPath, ['-e', 'setInterval(() => {}, 60_000)'], { stdio: 'ignore' })
  const exited = once(unrelated, 'exit')
  t.onTestFinished(async () => {
    if (unrelated.exitCode === null && unrelated.signalCode === null) unrelated.kill('SIGKILL')
    assert.ok(await settlesWithin(exited, 5_000), 'the unrelated test process was reaped')
  })
  let fd
  try {
    assert.ok(unrelated.pid !== undefined)
    fd = fs.openSync(`/proc/${unrelated.pid}/stat`, 'r')
    unrelated.kill('SIGKILL')
    assert.ok(await settlesWithin(exited, 5_000), 'the process exited before the stat read')
    assert.throws(() => fs.readFileSync(fd, 'utf8'), { code: 'ESRCH' })

    // Reproduce this exact read boundary with the real group identities and
    // the stale directory entry. Vitest isolates this file in its own worker;
    // the synchronous scan and restoration do not span an async boundary.
    const originalList = fs.readdirSync
    const originalRead = fs.readFileSync
    try {
      fs.readdirSync = (path, ...args) => path === '/proc'
        ? [String(unrelated.pid), String(child.pid), String(descendant.pid)]
        : originalList(path, ...args)
      fs.readFileSync = (path, ...args) => path === `/proc/${unrelated.pid}/stat`
        ? originalRead(fd, ...args)
        : originalRead(path, ...args)
      syncBuiltinESMExports()
      const members = listKernelGroupMembers(child.pid)
      assert.ok(Array.isArray(members), `a departed process must not invalidate the scan: ${JSON.stringify(members)}`)
      assert.ok(members.some(member => member.kind === 'alive'
        && member.identity.pid === descendant.pid
        && member.identity.startTicks === descendant.startTime
        && member.identity.pgid === child.pid
        && member.identity.sid === child.pid), 'the actual descendant remains a verified ownership witness')

      // A real read failure is not absence. Do not authorize an incomplete
      // scan just to tolerate the process-exit race.
      fs.readFileSync = (path, ...args) => {
        if (path === `/proc/${unrelated.pid}/stat`) throw Object.assign(new Error('read failed'), { code: 'EIO' })
        return originalRead(path, ...args)
      }
      syncBuiltinESMExports()
      assert.deepEqual(listKernelGroupMembers(child.pid), { kind: 'unknown', code: 'READ_FAILED' })
    } finally {
      fs.readdirSync = originalList
      fs.readFileSync = originalRead
      syncBuiltinESMExports()
    }
  } finally {
    if (fd !== undefined) fs.closeSync(fd)
  }
})

test('the FIRST group signal is not sent once the leader is already gone', { timeout: 30_000 }, async (t) => {
  if (POSIX_ONLY) t.skip(POSIX_ONLY)
  const { child, descendant, exited, marker } = await startOwnedGroup(t, 'owned-group-first-signal-')
  // The leader exits and is reaped BEFORE any teardown is requested: its pid —
  // and therefore the numeric pgid — may already name a different group, so
  // not even the first forwarded signal may be sent without proof.
  try { child.kill('SIGTERM') } catch { /* already gone */ }
  await exited
  const settled = await stopOwnedGroup(child, 'SIGTERM', { graceMs: 300, settleMs: 300 })
  assert.equal(settled, false)
  // The descendant ignores TERM; had the first signal been sent, it would have
  // recorded it. Nothing was signalled.
  assert.doesNotMatch(readFileSync(marker, 'utf8'), /ignored SIGTERM/u,
    'no group signal may be sent once the leader is gone')
  assert.equal(isExecuting(descendant), true)
})

test('a reused pgid is never signalled', { timeout: 30_000 }, async (t) => {
  if (POSIX_ONLY) t.skip(POSIX_ONLY)
  const { child, descendant, exited } = await startOwnedGroup(t, 'owned-group-reused-')
  // The read while the leader is alive is OUR identity; the read at escalation
  // time reports a DIFFERENT process under the same pid, and no witness exists.
  let leaderReads = 0
  const settled = await stopOwnedGroup(child, 'SIGTERM', {
    graceMs: 300,
    settleMs: 300,
    kernelIdentity: {
      ...REAL_IDENTITY,
      read: (pid) => (pid === child.pid
        ? scriptedLeader(pid, leaderReads++ === 0 ? 'ours' : 'theirs', process.pid, child.pid)
        : REAL_IDENTITY.read(pid)),
      listGroupMembers: () => [],
    },
  })
  assert.equal(settled, false)
  await exited
  assert.equal(isExecuting(descendant), true, 'a reused pgid must never receive SIGKILL')
})

test('a failed startup-witness wait still reaps the recorded descendant', { timeout: 30_000 }, async (t) => {
  if (POSIX_ONLY) t.skip(POSIX_ONLY)
  const fixture = startFixture(t, 'owned-group-wait-failure-')
  // The real descendant wrote its identity before announcing readiness.
  const records = await waitForPidRecords(fixture.pidsFile, 1, 20_000)
  const descendant = records.find((record) => record.kind === 'descendant')
  assert.ok(descendant !== undefined, `the descendant recorded its identity: ${JSON.stringify(records)}`)

  // A CONTROLLED waiter failure: the witness a startup would wait for is never
  // produced, which is the early failure that used to leave the descendant
  // executing.
  await assert.rejects(
    waitForFileLine(fixture.marker, /^never-produced-witness$/u, 40),
    /no line matching/u,
  )

  // The SAME cleanup that `life.defer` registered must run even though the test
  // failed before its readiness wait; `onTestFinished` then invokes it again safely.
  await fixture.cleanUp()
  const survivors = await waitForNoExecuting([descendant], 5_000)
  assert.deepEqual(survivors, [],
    `the test-owned cleanup ended the recorded descendant: ${JSON.stringify(survivors)}`)
})
