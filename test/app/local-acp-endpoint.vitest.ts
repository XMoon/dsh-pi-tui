/**
 * The one shared local ACP endpoint shape. These are pure string-contract
 * cases: the real Windows Named Pipe/OACL behavior is proved by the native
 * qualification, never by a fake ACL here.
 */
import assert from 'node:assert/strict'
import { test } from 'vitest'
import {
  acpPipeAddress,
  isSafeLocalAcpEndpoint,
} from '../../src/app/remote-process/local-acp-endpoint.ts'

const SCOPE_ID = '0123456789abcdef'.repeat(4)

test('only the exact local product pipe is admitted as a Windows ACP endpoint', () => {
  const accepted = acpPipeAddress(SCOPE_ID)
  assert.equal(accepted, `\\\\.\\pipe\\dsh-pi-tui-acp-${SCOPE_ID}`)
  assert.equal(isSafeLocalAcpEndpoint(accepted, 'win32'), true)
  const rejected = [
    '',
    '/tmp/acp.sock',
    'C:\\temp\\acp.sock',
    `\\\\\\\\server\\\\pipe\\\\dsh-pi-tui-acp-${SCOPE_ID}`,
    `\\\\?\\pipe\\dsh-pi-tui-acp-${SCOPE_ID}`,
    `\\\\.\\pipe\\dsh-pi-tui-acp-${SCOPE_ID}-extra`,
    `\\\\.\\pipe\\dsh-pi-tui-acp-${SCOPE_ID} `,
    `\\\\.\\pipe\\other-acp-${SCOPE_ID}`,
    `\\\\.\\pipe\\dsh-pi-tui-acp-${SCOPE_ID.toUpperCase()}`,
  ]
  for (const value of rejected) assert.equal(isSafeLocalAcpEndpoint(value, 'win32'), false, value)
})

test('POSIX keeps the absolute-no-control path rule and never accepts the Windows pipe', () => {
  assert.equal(isSafeLocalAcpEndpoint('/tmp/acp.sock', 'linux'), true)
  assert.equal(isSafeLocalAcpEndpoint('/private/tmp/dpt-501-scope/acp.sock', 'darwin'), true)
  assert.equal(isSafeLocalAcpEndpoint('acp.sock', 'linux'), false)
  assert.equal(isSafeLocalAcpEndpoint('/tmp/bad\npath', 'linux'), false)
  assert.equal(isSafeLocalAcpEndpoint(acpPipeAddress(SCOPE_ID), 'linux'), false)
})
