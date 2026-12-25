/**
 * Strict wire-boundary parsing for the private `piTuiRemoteAccess` contract.
 *
 * @module @xmoon76/dsh-pi-tui/test/runtime/remote/pi-tui-remote-access-contract
 */

import assert from 'node:assert/strict'
import { test } from 'vitest'
import {
  PI_TUI_REMOTE_ACCESS_GET_LOGIN_URL,
  PI_TUI_REMOTE_ACCESS_GET_STATUS,
  PI_TUI_REMOTE_ACCESS_NAMESPACE,
  parsePiTuiRemoteAccessLoginUrl,
  parsePiTuiRemoteAccessLoginUrlRequest,
  parsePiTuiRemoteAccessStatus,
} from '../../../src/runtime/remote/pi-tui-remote-access-contract.ts'

const STATUS = {
  bindHost: '127.0.0.1',
  port: 3081,
  listenOrigin: 'http://127.0.0.1:3081',
  publicUrl: '',
  trustedHosts: [],
  advertisedBaseUrl: 'http://127.0.0.1:3081/',
  reachability: 'local-only',
  webserverOverridden: false,
}

test('the status parser accepts only the exact token-free network status shape', () => {
  assert.deepEqual(parsePiTuiRemoteAccessStatus(STATUS), STATUS)
  for (const value of [
    { ...STATUS, extra: true },
    { ...STATUS, port: -1 },
    { ...STATUS, port: 65536 },
    { ...STATUS, bindHost: '' },
    { ...STATUS, reachability: 'unknown' },
    { ...STATUS, trustedHosts: ['ok', 1] },
    { ...STATUS, advertisedBaseUrl: 'http://127.0.0.1:3081/?token=secret' },
    { ...STATUS, advertisedBaseUrl: 'http://127.0.0.1:3081' },
    { ...STATUS, webserverOverridden: 'false' },
  ]) {
    assert.throws(() => parsePiTuiRemoteAccessStatus(value), TypeError)
  }
})

test('the login request parser accepts absent or one exact optional baseUrl', () => {
  assert.deepEqual(parsePiTuiRemoteAccessLoginUrlRequest(undefined), {})
  assert.deepEqual(parsePiTuiRemoteAccessLoginUrlRequest({}), {})
  assert.deepEqual(parsePiTuiRemoteAccessLoginUrlRequest({ baseUrl: 'https://proxy.example/ui/' }),
    { baseUrl: 'https://proxy.example/ui/' })
  for (const value of [
    { baseUrl: '' },
    { baseUrl: 1 },
    { baseUrl: 'https://proxy.example/', extra: true },
    'https://proxy.example/',
  ]) {
    assert.throws(() => parsePiTuiRemoteAccessLoginUrlRequest(value), TypeError)
  }
})

test('the login URL result parser requires exactly one absolute http(s) url', () => {
  assert.deepEqual(parsePiTuiRemoteAccessLoginUrl({ url: 'https://proxy.example/ui/?token=x' }),
    { url: 'https://proxy.example/ui/?token=x' })
  for (const value of [{}, { url: '' }, { url: '/relative' }, { url: 'ftp://x/' }, { url: 'http://x/', extra: 1 }]) {
    assert.throws(() => parsePiTuiRemoteAccessLoginUrl(value), TypeError)
  }
})

test('both descriptors use the one namespace and the login request is optional by wire contract', () => {
  assert.equal(PI_TUI_REMOTE_ACCESS_GET_STATUS.service, PI_TUI_REMOTE_ACCESS_NAMESPACE)
  assert.equal(PI_TUI_REMOTE_ACCESS_GET_STATUS.namespace, PI_TUI_REMOTE_ACCESS_NAMESPACE)
  assert.equal(PI_TUI_REMOTE_ACCESS_GET_LOGIN_URL.service, PI_TUI_REMOTE_ACCESS_NAMESPACE)
  assert.equal(PI_TUI_REMOTE_ACCESS_GET_LOGIN_URL.parameters.length, 1)
  assert.equal(PI_TUI_REMOTE_ACCESS_GET_LOGIN_URL.parameters[0]!.acceptsUndefined, true)
  assert.equal(PI_TUI_REMOTE_ACCESS_GET_LOGIN_URL.parameters[0]!.wire, 'request')
})
