/**
 * Windows local-discovery classification when the native bridge cannot load:
 * reads/writes report an explicit unavailable failure (never LOCAL_FILE_UNSAFE)
 * and cleanup still removes the exact instance's files instead of silently
 * skipping them.
 *
 * @module @xmoon76/dsh-pi-tui/test/app/local-discovery-win32-unavailable
 */

import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test, vi, type TestContext } from 'vitest'
import { testLifecycle } from '../support/temp-lifecycle.ts'
import { LOCAL_PROTOCOL, LocalScopeError, type LocalScope } from '../../src/app/remote-process/local-scope.ts'
import {
  buildHostInstanceRecord,
  cleanupOwnedFiles,
  readLocalRecord,
  writeLocalRecord,
} from '../../src/app/remote-process/local-discovery.ts'

vi.mock('../../src/runtime/native-process/win32.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/runtime/native-process/win32.ts')>()
  return {
    ...actual,
    win32PrivateFileStatus: () => 'unavailable',
    win32BridgeDiagnostic: () => ({ code: 'NATIVE_UNAVAILABLE' as const, stage: 'resolve-koffi' }),
    win32BridgeDiagnosticText: () => 'NATIVE_UNAVAILABLE [stage=resolve-koffi]',
  }
})

function withWin32Platform(run: () => void): void {
  const descriptor = Object.getOwnPropertyDescriptor(process, 'platform')
  Object.defineProperty(process, 'platform', { ...descriptor, value: 'win32' })
  try {
    run()
  } finally {
    if (descriptor !== undefined) Object.defineProperty(process, 'platform', descriptor)
  }
}

function fixture(t: TestContext): LocalScope {
  const root = testLifecycle({ after: t.onTestFinished }).tempDir('dsh-local-discovery-win32-')
  return {
    scopeId: 'scope-fixture',
    dshHome: join(root, 'home'),
    profileRealpath: join(root, 'profile'),
    dir: root,
    bundleVersion: '0.5.4',
    dshVersion: '0.2.1-rc.4',
    buildId: 'a'.repeat(64),
  }
}

function win32Record(scope: LocalScope) {
  const shared = {
    scopeId: scope.scopeId,
    profileRealpath: scope.profileRealpath,
    instanceId: randomUUID(),
    hostPid: process.pid,
    origin: 'http://127.0.0.1:41001',
    protocol: LOCAL_PROTOCOL as typeof LOCAL_PROTOCOL,
    bundleVersion: scope.bundleVersion,
    dshVersion: scope.dshVersion,
    buildId: scope.buildId,
  }
  return buildHostInstanceRecord(shared, {
    schema: 3,
    hostKernelIdentity: {
      platform: 'win32',
      pid: process.pid,
      ownerSid: 'S-1-5-21-1-2-3-1001',
      creationFiletime: '1',
    },
  })
}

test('an unavailable Win32 bridge fails reads and writes explicitly without claiming the file is unsafe', (t) => {
  const scope = fixture(t)
  const record = win32Record(scope)
  withWin32Platform(() => {
    assert.throws(
      () => readLocalRecord(scope),
      (error: unknown) => error instanceof LocalScopeError
        && error.code === 'LOCAL_FILE_UNAVAILABLE'
        && error.message.includes('NATIVE_UNAVAILABLE [stage=resolve-koffi]'),
    )
    assert.throws(
      () => writeLocalRecord(scope, record),
      (error: unknown) => error instanceof LocalScopeError
        && error.code === 'LOCAL_FILE_UNAVAILABLE'
        && error.message.includes('NATIVE_UNAVAILABLE [stage=resolve-koffi]'),
    )
    assert.equal(existsSync(join(scope.dir, 'instance.json')), false)
    assert.deepEqual(readdirSync(scope.dir), [])
  })
})

test('cleanup removes exact-instance files when the Win32 bridge is unavailable', (t) => {
  const scope = fixture(t)
  const instanceId = randomUUID()
  for (const file of ['instance.json', 'launch.json']) {
    writeFileSync(join(scope.dir, file), `${JSON.stringify({ instanceId })}\n`)
  }
  withWin32Platform(() => { cleanupOwnedFiles(scope, instanceId) })
  assert.deepEqual(readdirSync(scope.dir), [])
})
