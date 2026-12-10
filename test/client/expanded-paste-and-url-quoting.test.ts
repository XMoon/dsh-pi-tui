/** URL launcher boundaries. */

import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { test } from 'node:test'
import { openerFor } from '../../src/client/url/open.ts'

test('openerFor carries hostile Windows URLs only as Base64 data through system PowerShell EncodedCommand', () => {
  const hostile = 'https://example.com/?a=1&b=%26&c="quoted"'
  const { command, args } = openerFor(hostile, 'win32', 'D:\\AltRoot')
  assert.equal(command, 'D:\\AltRoot\\System32\\WindowsPowerShell\\v1.0\\powershell.exe')
  assert.deepEqual(args.slice(0, 4), ['-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand'])
  assert.equal(args.length, 5)
  assert.match(args[4]!, /^[A-Za-z0-9+/]+={0,2}$/u, 'the EncodedCommand payload must be Base64-only')
  const script = Buffer.from(args[4]!, 'base64').toString('utf16le')
  const urlData = /FromBase64String\('([A-Za-z0-9+/]+={0,2})'\)/u.exec(script)?.[1]
  assert.ok(urlData !== undefined, 'the fixed script must carry one Base64 data literal')
  assert.equal(Buffer.from(urlData, 'base64').toString('utf8'), hostile)
  assert.ok(!script.includes(hostile), 'the raw URL must not become PowerShell source')
  assert.ok(!script.includes('&'), 'query metacharacters must not enter the fixed script')
  assert.ok(script.endsWith('Start-Process -FilePath $url -ErrorAction Stop'), 'the fixed script must request the default handler and fail truthfully')
  assert.throws(() => openerFor(hostile, 'win32', ''), /system root is unavailable/u)
  assert.throws(() => openerFor(hostile, 'win32', 'D:AltRoot'), /system root is unavailable/u)
})

test('openerFor passes the URL through on unix platforms', () => {
  assert.deepEqual(openerFor('https://example.com/x', 'darwin'), { command: 'open', args: ['https://example.com/x'] })
  assert.deepEqual(openerFor('https://example.com/x', 'linux'), { command: 'xdg-open', args: ['https://example.com/x'] })
})
