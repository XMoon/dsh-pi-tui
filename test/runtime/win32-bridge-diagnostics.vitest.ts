/**
 * Win32 bridge failure diagnostics: non-throwing native queries expose a
 * sanitized stage/errno classification and never their anchor or path.
 *
 * @module @xmoon76/dsh-pi-tui/test/runtime/win32-bridge-diagnostics
 */

import assert from 'node:assert/strict'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'vitest'
import {
  win32BridgeDiagnostic,
  win32BridgeDiagnosticText,
  win32CurrentTokenSid,
  win32FileAttributes,
  win32PrivateDirectoryStatus,
  win32PrivateFileStatus,
} from '../../src/runtime/native-process/win32.ts'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const NON_DSH_ANCHOR = join(ROOT, 'package.json')

test('a failed bridge load preserves safe stage diagnostics through non-throwing Win32 queries', () => {
  assert.equal(win32FileAttributes('C:\\fixture\\log.txt', NON_DSH_ANCHOR), undefined)
  assert.equal(win32PrivateFileStatus(join(ROOT, 'package.json'), NON_DSH_ANCHOR), 'unavailable')
  assert.equal(win32PrivateDirectoryStatus(ROOT, NON_DSH_ANCHOR), 'unavailable')
  assert.equal(win32CurrentTokenSid(NON_DSH_ANCHOR), undefined)
  assert.deepEqual(win32BridgeDiagnostic(), {
    code: 'NATIVE_UNAVAILABLE',
    stage: 'resolve-koffi',
  })
  assert.equal(win32BridgeDiagnosticText(), 'NATIVE_UNAVAILABLE [stage=resolve-koffi]')
  assert.doesNotMatch(win32BridgeDiagnosticText() ?? '', /package\.json|dsh-pi-tui|\/Users\//u)
})
