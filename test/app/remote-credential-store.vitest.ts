/**
 * Real-filesystem tests for the private 0600 remote credential cache: the
 * official cross-process lock, same-directory atomic replacement, strict
 * schema/permission refusal and idempotent ENOENT logout.
 *
 * @module @xmoon76/dsh-pi-tui/test/app/remote-credential-store
 */

import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { promisify } from 'node:util'
import { test } from 'vitest'
import { testLifecycle } from '../support/temp-lifecycle.ts'
import {
  canonicalRemoteBaseUrl,
  createRemoteCredentialStore,
  RemoteCredentialStoreError,
  remoteCredentialStorePath,
  REMOTE_CREDENTIALS_DIRECTORY,
  REMOTE_CREDENTIALS_FILE,
} from '../../src/app/remote-process/remote-credential-store.ts'

const execFileAsync = promisify(execFile)
const ANCHOR = fileURLToPath(new URL('../../package.json', import.meta.url))
const STORE_MODULE_URL = pathToFileURL(
  fileURLToPath(new URL('../../src/app/remote-process/remote-credential-store.ts', import.meta.url)),
).href
const URL_A = 'http://192.168.1.20:3081/'
const URL_B = 'https://proxy.example/ui/'

function fields(cookie: string, now = Date.now(), maxAgeMs = 30 * 24 * 60 * 60 * 1000) {
  return { cookie, expiresAtMs: now + maxAgeMs, maxAgeMs, updatedAtMs: now }
}

test('canonical base URLs are trailing-slash HTTP(S) URLs without credentials, query or fragment', () => {
  assert.equal(canonicalRemoteBaseUrl('http://192.168.1.20:3081'), 'http://192.168.1.20:3081/')
  assert.equal(canonicalRemoteBaseUrl('https://proxy.example/ui'), 'https://proxy.example/ui/')
  for (const invalid of [
    'http://host/?token=x',
    'http://host/#frag',
    'http://user:pass@host/',
    'file:///tmp/x',
    'http://host/ path',
    '',
  ]) {
    assert.throws(() => canonicalRemoteBaseUrl(invalid), RemoteCredentialStoreError)
  }
})

test('commit creates the 0700/0600 store only on write and preserves disjoint targets and revisions', async t => {
  const life = testLifecycle({ after: t.onTestFinished })
  const root = life.tempDir('remote-cred-store-')
  const home = join(root, 'missing', 'home')
  const store = await createRemoteCredentialStore({ dshAnchor: ANCHOR, dshHome: home })
  const path = remoteCredentialStorePath(home)
  assert.equal(path, join(home, REMOTE_CREDENTIALS_DIRECTORY, REMOTE_CREDENTIALS_FILE))
  assert.equal(await store.read(URL_A), undefined, 'reading before any write creates nothing')
  assert.equal(existsSync(home), false)

  const firstFields = fields('dsh-login=first')
  const first = await store.commit({ baseUrl: URL_A, expected: { kind: 'absent' }, fields: firstFields })
  assert.equal(first.saved, true)
  const directory = join(home, REMOTE_CREDENTIALS_DIRECTORY)
  assert.equal(statSync(directory).isDirectory(), true)
  if (process.platform !== 'win32') {
    assert.equal(statSync(directory).mode & 0o777, 0o700)
    assert.equal(statSync(path).mode & 0o777, 0o600)
  }
  assert.deepEqual(await store.read(URL_A), first.saved ? first.entry : undefined)

  const second = await store.commit({ baseUrl: URL_B, expected: { kind: 'absent' }, fields: fields('dsh-login=second') })
  assert.equal(second.saved, true)
  const both = await store.readAll()
  assert.equal(both.get(URL_A)?.cookie, 'dsh-login=first')
  assert.equal(both.get(URL_B)?.cookie, 'dsh-login=second', 'disjoint target is preserved')
  assert.notEqual(first.saved && first.entry.revision, second.saved && second.entry.revision)

  const stale = await store.commit({
    baseUrl: URL_A,
    expected: { kind: 'absent' },
    fields: fields('dsh-login=wrong'),
  })
  assert.deepEqual(stale, { saved: false, reason: 'exists' })
  const changed = await store.commit({
    baseUrl: URL_A,
    expected: { kind: 'revision', revision: 'not-the-current-revision' },
    fields: fields('dsh-login=wrong'),
  })
  assert.deepEqual(changed, { saved: false, reason: 'changed' })
  assert.equal((await store.read(URL_A))?.cookie, 'dsh-login=first', 'a failed conditional write never overwrites')

  const initialRevision = first.saved ? first.entry.revision : ''
  const renewed = await store.commit({
    baseUrl: URL_A,
    expected: { kind: 'revision', revision: initialRevision },
    fields: fields('dsh-login=renewed'),
  })
  assert.equal(renewed.saved, true)
  assert.equal((await store.read(URL_A))?.cookie, 'dsh-login=renewed')
  assert.equal((await store.read(URL_B))?.cookie, 'dsh-login=second', 'updating A never removes B')
  assert.equal(await store.delete(URL_B), 'removed')
  assert.equal(await store.delete(URL_B), 'absent')
  assert.equal((await store.read(URL_A))?.cookie, 'dsh-login=renewed')
})

test('a missing private directory makes logout idempotent without creating the directory or a lock', async t => {
  const life = testLifecycle({ after: t.onTestFinished })
  const root = life.tempDir('remote-cred-enoent-')
  const home = join(root, 'missing-home')
  const store = await createRemoteCredentialStore({ dshAnchor: ANCHOR, dshHome: home })
  assert.equal(await store.delete(URL_A), 'absent')
  assert.equal(existsSync(home), false)
  assert.equal(existsSync(join(home, REMOTE_CREDENTIALS_DIRECTORY)), false)
  assert.equal(existsSync(`${remoteCredentialStorePath(home)}.lock`), false)
})

test('an old renewal cannot resurrect an entry removed by logout', async t => {
  const life = testLifecycle({ after: t.onTestFinished })
  const home = life.tempDir('remote-cred-logout-race-')
  const store = await createRemoteCredentialStore({ dshAnchor: ANCHOR, dshHome: home })
  const saved = await store.commit({ baseUrl: URL_A, expected: { kind: 'absent' }, fields: fields('dsh-login=old') })
  assert.equal(saved.saved, true)
  const revision = saved.saved ? saved.entry.revision : ''
  assert.equal(await store.delete(URL_A), 'removed')
  const resurrect = await store.commit({
    baseUrl: URL_A,
    expected: { kind: 'revision', revision },
    fields: fields('dsh-login=resurrected'),
  })
  assert.deepEqual(resurrect, { saved: false, reason: 'removed' })
  assert.equal(await store.read(URL_A), undefined)
  const after = await store.readAll()
  assert.equal(after.size, 0)
})

test('a deleted residual cache directory is not recreated by an old conditional renewal', async t => {
  const life = testLifecycle({ after: t.onTestFinished })
  const home = life.tempDir('remote-cred-deleted-dir-')
  const store = await createRemoteCredentialStore({ dshAnchor: ANCHOR, dshHome: home })
  const saved = await store.commit({ baseUrl: URL_A, expected: { kind: 'absent' }, fields: fields('dsh-login=old') })
  assert.equal(saved.saved, true)
  const revision = saved.saved ? saved.entry.revision : ''
  const directory = join(home, REMOTE_CREDENTIALS_DIRECTORY)
  rmSync(directory, { recursive: true, force: true })
  const renewal = await store.commit({
    baseUrl: URL_A,
    expected: { kind: 'revision', revision },
    fields: fields('dsh-login=renewed'),
  })
  assert.deepEqual(renewal, { saved: false, reason: 'removed' })
  assert.equal(existsSync(directory), false, 'the deleted private directory is not recreated')
  assert.equal(existsSync(`${remoteCredentialStorePath(home)}.lock`), false)
  assert.equal(await store.read(URL_A), undefined)
})

test('an existing DSH home mode is never chmod-ed while the private subdirectory is 0700', async t => {
  if (process.platform === 'win32') return
  const life = testLifecycle({ after: t.onTestFinished })
  const home = life.tempDir('remote-cred-home-mode-')
  chmodSync(home, 0o755)
  const store = await createRemoteCredentialStore({ dshAnchor: ANCHOR, dshHome: home })
  const saved = await store.commit({ baseUrl: URL_A, expected: { kind: 'absent' }, fields: fields('dsh-login=one') })
  assert.equal(saved.saved, true)
  assert.equal(statSync(home).mode & 0o777, 0o755, 'the existing DSH home is left untouched')
  assert.equal(statSync(join(home, REMOTE_CREDENTIALS_DIRECTORY)).mode & 0o777, 0o700)
})

test('symlink, oversized, malformed and bad-mode cache files fail closed without overwrite', async t => {
  const life = testLifecycle({ after: t.onTestFinished })
  for (const scenario of ['symlink', 'oversized', 'malformed', 'bad-mode', 'bad-dir-mode'] as const) {
    const home = life.tempDir(`remote-cred-${scenario}-`)
    const dir = join(home, REMOTE_CREDENTIALS_DIRECTORY)
    mkdirSync(dir, { mode: 0o700 })
    if (process.platform !== 'win32') chmodSync(dir, 0o700)
    const path = join(dir, REMOTE_CREDENTIALS_FILE)
    const valid = JSON.stringify({ [URL_A]: { ...fields('dsh-login=safe'), revision: 'rev-safe' } })
    if (scenario === 'symlink') {
      const target = join(home, 'target.json')
      writeFileSync(target, valid, { mode: 0o600 })
      symlinkSync(target, path)
    } else if (scenario === 'oversized') {
      writeFileSync(path, Buffer.alloc(64 * 1024 + 1, 0x20), { mode: 0o600 })
      if (process.platform !== 'win32') chmodSync(path, 0o600)
    } else if (scenario === 'malformed') {
      writeFileSync(path, '{"not-json":', { mode: 0o600 })
      if (process.platform !== 'win32') chmodSync(path, 0o600)
    } else if (scenario === 'bad-mode') {
      writeFileSync(path, valid, { mode: 0o644 })
      chmodSync(path, 0o644)
    } else {
      chmodSync(dir, 0o755)
      writeFileSync(path, valid, { mode: 0o600 })
      chmodSync(path, 0o600)
    }
    const store = await createRemoteCredentialStore({ dshAnchor: ANCHOR, dshHome: home })
    const before = scenario === 'symlink' ? readFileSync(join(home, 'target.json'), 'utf8') : readFileSync(path, 'utf8')
    await assert.rejects(store.read(URL_A), RemoteCredentialStoreError, scenario)
    await assert.rejects(store.commit({
      baseUrl: URL_A,
      expected: { kind: 'absent' },
      fields: fields('dsh-login=attempt'),
    }), RemoteCredentialStoreError, `${scenario}: commit must fail closed`)
    await assert.rejects(store.delete(URL_A), RemoteCredentialStoreError, `${scenario}: delete must fail closed`)
    const after = scenario === 'symlink' ? readFileSync(join(home, 'target.json'), 'utf8') : readFileSync(path, 'utf8')
    assert.equal(after, before, `${scenario}: the foreign/unsafe file was never overwritten`)
    if (scenario === 'symlink' && process.platform !== 'win32') unlinkSync(path)
  }
})

test('a cache file whose UTF-8 decode exceeds the byte cap keeps REMOTE_CREDENTIALS_LIMIT', async t => {
  const reason = process.platform === 'win32' ? 'POSIX mode/decoding fixture' : false
  if (reason) t.skip(reason)
  const life = testLifecycle({ after: t.onTestFinished })
  const home = life.tempDir('remote-cred-decode-limit-')
  const dir = join(home, REMOTE_CREDENTIALS_DIRECTORY)
  mkdirSync(dir, { mode: 0o700 })
  chmodSync(dir, 0o700)
  const path = join(dir, REMOTE_CREDENTIALS_FILE)
  writeFileSync(path, Buffer.alloc(64 * 1024, 0xff), { mode: 0o600 })
  chmodSync(path, 0o600)
  const store = await createRemoteCredentialStore({ dshAnchor: ANCHOR, dshHome: home })
  await assert.rejects(
    store.read(URL_A),
    (error: unknown) => error instanceof RemoteCredentialStoreError && error.code === 'REMOTE_CREDENTIALS_LIMIT',
  )
})

test('two real processes commit disjoint URLs and out-of-order same-URL renewals serialize on the official lock', async t => {
  const life = testLifecycle({ after: t.onTestFinished })
  const root = life.tempDir('remote-cred-multiproc-')
  const home = join(root, 'home')
  const script = [
    `import { createRemoteCredentialStore } from ${JSON.stringify(STORE_MODULE_URL)}`,
    'const { anchor, home, baseUrl, cookie, expected, ready, go } = process.env',
    'const store = await createRemoteCredentialStore({ dshAnchor: anchor, dshHome: home })',
    'if (expected !== undefined && expected !== "") {',
    `  const fs = await import('node:fs')`,
    '  fs.writeFileSync(ready, process.pid.toString())',
    '  while (!fs.existsSync(go)) await new Promise(resolve => setTimeout(resolve, 10))',
    '}',
    'const result = await store.commit({',
    '  baseUrl,',
    '  expected: expected === undefined || expected === "" ? { kind: "absent" } : { kind: "revision", revision: expected },',
    '  fields: { cookie, expiresAtMs: Date.now() + 300000, maxAgeMs: 300000, updatedAtMs: Date.now() },',
    '})',
    'process.stdout.write(JSON.stringify(result))',
    'process.exit(0)',
  ].join('\n')
  const startChild = (env: NodeJS.ProcessEnv) =>
    execFileAsync(process.execPath, ['--import', 'tsx/esm', '--input-type=module', '-e', script], {
      cwd: process.cwd(),
      env: { ...process.env, ...env },
      timeout: 30_000,
    }).then(result => JSON.parse(result.stdout) as { saved: boolean; reason?: string; entry?: { revision: string } })
  const runChild = async (env: NodeJS.ProcessEnv) => await startChild(env)
  // Disjoint URLs: both processes must end with both entries present.
  const disjoint = await Promise.all([
    runChild({
      anchor: ANCHOR, home, baseUrl: URL_A, cookie: 'dsh-login=proc-a', expected: '', ready: '', go: '',
    }),
    runChild({
      anchor: ANCHOR, home, baseUrl: URL_B, cookie: 'dsh-login=proc-b', expected: '', ready: '', go: '',
    }),
  ])
  assert.deepEqual(disjoint.map(result => result.saved), [true, true])
  const store = await createRemoteCredentialStore({ dshAnchor: ANCHOR, dshHome: home })
  assert.equal((await store.read(URL_A))?.cookie, 'dsh-login=proc-a')
  assert.equal((await store.read(URL_B))?.cookie, 'dsh-login=proc-b')

  // Same URL: both processes read the SAME starting revision and race to commit.
  const initial = await store.read(URL_A)
  assert.ok(initial !== undefined)
  const readyA = join(root, 'ready-a')
  const readyB = join(root, 'ready-b')
  const go = join(root, 'go')
  const pendingA = startChild({
    anchor: ANCHOR, home, baseUrl: URL_A, cookie: 'dsh-login=race-a', expected: initial.revision, ready: readyA, go,
  })
  const pendingB = startChild({
      anchor: ANCHOR, home, baseUrl: URL_A, cookie: 'dsh-login=race-b', expected: initial.revision, ready: readyB, go,
  })
  const barrierDeadline = Date.now() + 15_000
  while ((!existsSync(readyA) || !existsSync(readyB)) && Date.now() < barrierDeadline) {
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  assert.equal(existsSync(readyA) && existsSync(readyB), true, 'both contenders reached the barrier')
  writeFileSync(go, 'go')
  const [childA, childB] = await Promise.all([pendingA, pendingB])
  assert.equal([childA.saved, childB.saved].filter(Boolean).length, 1, 'exactly one conditional commit wins')
  assert.equal([childA, childB].filter(result => !result.saved)[0]?.reason, 'changed')
  const final = await store.read(URL_A)
  assert.ok(final !== undefined)
  assert.ok(final.cookie === 'dsh-login=race-a' || final.cookie === 'dsh-login=race-b')
  assert.notEqual(final.revision, initial.revision)
})
