import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session'
import { createLiveSession } from '@deepseek-ai/dsh-agent-loop-testkit'
import type { RemoteResult } from '@deepseek-ai/dsh-typert-protocol'
import { directoryListingOf } from '../../src/app/remote-process/native-client-files.ts'
import { remoteFailureCode } from '../../src/runtime/remote/write-failure.ts'
import { isRemoteBusinessRefusalCode } from '../../src/runtime/write-outcome.ts'
import { createRemoteClientRuntime } from '../support/m3-inprocess/client-runtime.ts'
import { createRemoteHostRuntime } from '../support/m3-inprocess/host-runtime.ts'
import { createRemoteApplicationHostFixture, testLifecycle } from '../support/remote-application-fixture.ts'

function okValue<T>(outcome: RemoteResult<T>, label: string): T {
  assert.equal(outcome.ok, true, `${label}: ${JSON.stringify(outcome)}`)
  if (!outcome.ok) throw new Error(label)
  return outcome.value
}

function refusedCode<T>(outcome: RemoteResult<T>, label: string): string {
  assert.equal(outcome.ok, false, `${label}: expected a refusal, got ${JSON.stringify(outcome)}`)
  if (outcome.ok) throw new Error(label)
  const code = remoteFailureCode(outcome.error)
  assert.ok(code !== undefined && isRemoteBusinessRefusalCode(code), `${label}: not a business refusal: ${String(code)}`)
  return code
}

test('the real Host workspaceFiles.list serves a cold Session from the Host workspace, not Client cwd', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const host = await createRemoteApplicationHostFixture(life, 'x7-files-wire-preset')
  const workspace = life.tempDir('x7-files-wire-workspace-')
  assert.notEqual(workspace, process.cwd(), 'the Host workspace must be distinct from the Client cwd')
  const docs = join(workspace, 'docs')
  mkdirSync(docs, { recursive: true })
  const report = 'x7 wire report\n'
  writeFileSync(join(docs, 'report.md'), report)
  writeFileSync(join(workspace, 'root.txt'), 'root')

  const sessionId = SessionId('x7-files-wire-session')
  await createLiveSession(host.ctx, { id: sessionId, meta: { cwd: workspace } })
  assert.equal(host.ctx.agents.list().length, 0, 'the fixture starts with no Agent')
  assert.equal(host.ctx.sessions.get(sessionId)?.header.cwd, workspace)

  const hostRuntime = await createRemoteHostRuntime(host.ctx)
  life.defer(() => hostRuntime.dispose())
  const client = await createRemoteClientRuntime({ carrier: hostRuntime.carrier })
  life.defer(() => client.dispose())

  const signal = new AbortController().signal
  const rootRaw = okValue(await client.remote.workspaceFiles.list(sessionId, { path: workspace }, signal), 'root list')
  const root = directoryListingOf(rootRaw)
  assert.deepEqual(root, {
    path: '',
    entries: [
      { name: 'docs', type: 'directory' },
      { name: 'root.txt', type: 'file', size: 4 },
    ],
    truncated: false,
  })
  assert.notEqual(root.entries, rootRaw.entries)
  ;(rootRaw.entries[0] as { name: string }).name = 'mutated-after-listing'
  assert.equal(root.entries[0]!.name, 'docs', 'the detached listing cannot be mutated through the wire value')

  const docsRaw = okValue(await client.remote.workspaceFiles.list(sessionId, { path: docs }, signal), 'docs list')
  const docsListing = directoryListingOf(docsRaw)
  assert.deepEqual(docsListing, {
    path: 'docs',
    entries: [{ name: 'report.md', type: 'file', size: Buffer.byteLength(report) }],
    truncated: false,
  })

  // Chain the returned entry back into the official byte read.
  const child = docsListing.entries[0]!
  const relativePath = docsListing.path === '' ? child.name : `${docsListing.path}/${child.name}`
  assert.equal(relativePath, 'docs/report.md')
  const bytes = okValue(await client.remote.workspaceFiles.readBytes(
    sessionId,
    { path: relativePath },
    { baseFile: join(workspace, 'root.txt') },
    signal,
  ), 'readBytes')
  assert.equal(new TextDecoder().decode(bytes.data), report)
  assert.equal(bytes.bytes, Buffer.byteLength(report))
  assert.equal(bytes.offset, 0)
  assert.equal(bytes.eof, true)
  assert.equal(typeof bytes.version, 'string')
  assert.ok(bytes.version.length > 0)

  assert.equal(host.ctx.agents.list().length, 0, 'listing and reading a cold Session must not activate an Agent')
})

test('the real Host workspaceFiles.list caps entries with the official truncated flag', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const host = await createRemoteApplicationHostFixture(life, 'x7-files-wire-bulk-preset')
  const workspace = life.tempDir('x7-files-wire-bulk-workspace-')
  const bulk = join(workspace, 'bulk')
  mkdirSync(bulk, { recursive: true })
  for (let index = 0; index < 2001; index += 1) {
    writeFileSync(join(bulk, `entry-${String(index).padStart(4, '0')}.txt`), '')
  }
  const sessionId = SessionId('x7-files-wire-bulk-session')
  await createLiveSession(host.ctx, { id: sessionId, meta: { cwd: workspace } })

  const hostRuntime = await createRemoteHostRuntime(host.ctx)
  life.defer(() => hostRuntime.dispose())
  const client = await createRemoteClientRuntime({ carrier: hostRuntime.carrier })
  life.defer(() => client.dispose())

  const listing = directoryListingOf(okValue(
    await client.remote.workspaceFiles.list(sessionId, { path: bulk }, new AbortController().signal),
    'bulk list',
  ))
  assert.equal(listing.path, 'bulk')
  assert.equal(listing.truncated, true)
  assert.equal(listing.entries.length, 2000, 'the official default entry cap is exact')
  assert.ok(listing.entries.every(entry => entry.type === 'file'))
})

test('the real Host workspaceFiles.list refusals are the official workspace-file and lookup failures', async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const host = await createRemoteApplicationHostFixture(life, 'x7-files-wire-negative-preset')
  const workspace = life.tempDir('x7-files-wire-negative-workspace-')
  const docs = join(workspace, 'docs')
  mkdirSync(docs, { recursive: true })
  writeFileSync(join(docs, 'report.md'), 'a file, not a directory\n')
  const outside = join(workspace, '..', 'x7-files-wire-outside')
  mkdirSync(outside, { recursive: true })
  writeFileSync(join(outside, 'outside.txt'), 'outside\n')

  const sessionId = SessionId('x7-files-wire-negative-session')
  await createLiveSession(host.ctx, { id: sessionId, meta: { cwd: workspace } })

  const hostRuntime = await createRemoteHostRuntime(host.ctx)
  life.defer(() => hostRuntime.dispose())
  const client = await createRemoteClientRuntime({ carrier: hostRuntime.carrier })
  life.defer(() => client.dispose())
  const signal = new AbortController().signal

  assert.equal(refusedCode(await client.remote.workspaceFiles.list(sessionId, { path: outside }, signal), 'outside'), 'workspace-file/outside-workspace')
  assert.equal(refusedCode(await client.remote.workspaceFiles.list(sessionId, { path: join(docs, 'report.md') }, signal), 'file'), 'workspace-file/not-directory')
  assert.equal(refusedCode(await client.remote.workspaceFiles.list(sessionId, { path: join(docs, 'missing') }, signal), 'missing'), 'workspace-file/not-found')
  assert.equal(refusedCode(await client.remote.workspaceFiles.list(sessionId, { path: '.' }, signal), 'relative root'), 'gateway/bad-request')
  assert.equal(refusedCode(await client.remote.workspaceFiles.readBytes(sessionId, { path: 'docs/report.md' }, {}, signal), 'relative read'), 'gateway/bad-request')
  assert.equal(refusedCode(
    await client.remote.workspaceFiles.list(sessionId, { path: workspace, hostId: 'x7-files-wire-unknown-host' }, signal),
    'unknown host',
  ), 'workspace-file/host-not-authorized')
  // A single-file read is authorized on the host filesystem, not confined to
  // the workspace directory; a directory listing outside the roots stays refused.
  const outsideRead = okValue(await client.remote.workspaceFiles.readBytes(
    sessionId,
    { path: join(outside, 'outside.txt') },
    {},
    signal,
  ), 'outside single-file read')
  assert.equal(new TextDecoder().decode(outsideRead.data), 'outside\n')
  const missingSession = refusedCode(
    await client.remote.workspaceFiles.list(SessionId('x7-files-wire-missing-session'), { path: workspace }, signal),
    'missing session',
  )
  assert.match(missingSession, /^(?:gateway\/lookup-|workspace-file\/)/u)
})
