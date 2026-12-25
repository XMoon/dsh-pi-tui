/**
 * The pure Host network-policy boundary: concrete bind-address validation,
 * the upstream-1:1 public URL / trusted authority gates, advertised-base
 * derivation and the Q1/Q2 network advisories.
 *
 * @module @xmoon76/dsh-pi-tui/test/runtime/remote/network-policy
 */

import assert from 'node:assert/strict'
import { test } from 'vitest'
import {
  assertConcreteBindHost,
  assertTrustedAuthority,
  isConcreteBindHost,
  isLoopbackBindHost,
  isTrustedBaseUrl,
  lanAutoPortAdvisory,
  parseLocalBindOrigin,
  parsePublicUrl,
  publicUrlTrustWarning,
  resolveAdvertisedBaseUrl,
  resolveReachability,
} from '../../../src/runtime/remote/network-policy.ts'

test('only concrete non-wildcard IP literals are bind hosts', () => {
  for (const host of ['127.0.0.1', '127.1.2.3', '192.168.1.10', '::1', '::ffff:127.0.0.1', 'fe80::1', '2001:db8::1']) {
    assert.equal(isConcreteBindHost(host), true, host)
    assert.doesNotThrow(() => assertConcreteBindHost(host))
  }
  // A loopback IPv6 zone is expressible (the official bindUrlHost drops it);
  // any non-loopback zone has no URL form and is refused.
  assert.equal(isConcreteBindHost('::1%lo0'), true)
  for (const host of [
    '',
    'localhost',
    '0.0.0.0',
    '::',
    '0:0:0:0:0:0:0:0',
    '::ffff:0.0.0.0',
    '::ffff:0:0',
    '127.0.0.1%lo0',
    '::1%bad zone',
    'fe80::1%en0',
    '2001:db8::1%en0',
    '[::1]',
    '127.0.0.1:3081',
    '300.1.1.1',
    '01.2.3.4',
  ]) {
    assert.equal(isConcreteBindHost(host), false, `${JSON.stringify(host)} must be refused`)
    assert.throws(() => assertConcreteBindHost(host), /concrete non-wildcard/u)
  }
})

test('only canonical plaintext HTTP concrete-IP origins are local bind origins', () => {
  for (const origin of ['http://127.0.0.1:3081', 'http://127.0.0.1', 'http://[::1]:3081', 'http://192.168.1.4:3081']) {
    assert.notEqual(parseLocalBindOrigin(origin), undefined, origin)
  }
  for (const origin of [
    'https://127.0.0.1:3081',
    'http://0.0.0.0:3081',
    'http://[::]:3081',
    'http://localhost:3081',
    'http://127.0.0.1:3081/other',
    'http://127.0.0.1:3081/?x=1',
    'http://user:pass@127.0.0.1:3081',
    'http://127.0.0.1:80',
    'http://127.0.0.1:0',
    'http://[fe80::1%25lo0]:3081',
  ]) {
    assert.equal(parseLocalBindOrigin(origin), undefined, origin)
  }
})

test('parsePublicUrl keeps the upstream rejection rules and trailing-slash normalization', () => {
  assert.equal(parsePublicUrl('https://proxy.example/ui').href, 'https://proxy.example/ui/')
  assert.equal(parsePublicUrl('http://127.0.0.1:3081').href, 'http://127.0.0.1:3081/')
  for (const value of [
    ' https://proxy.example',
    'https://proxy.example/ui\t',
    'ftp://proxy.example',
    'proxy.example/ui',
    'https://proxy.example/?x=1',
    'https://proxy.example/#frag',
    'https://',
    'https:///ui',
    'https://user@proxy.example/ui',
    'https://@proxy.example/ui',
  ]) {
    assert.throws(() => parsePublicUrl(value), /publicUrl/u, JSON.stringify(value))
  }
})

test('trustedHosts entries must be canonical bare host[:port] authorities', () => {
  for (const entry of ['example.com', 'example.com:3081', 'EXAMPLE.com', '127.0.0.1', '127.0.0.1:3081', '[::1]', '[::1]:3081']) {
    assert.doesNotThrow(() => assertTrustedAuthority(entry), entry)
  }
  for (const entry of [
    '',
    'example.com/path',
    'user@example.com',
    'example.com:3081 ',
    'example.com:',
    'example.com:080',
    '0x7f.0.0.1',
    '::1',
  ]) {
    assert.throws(() => assertTrustedAuthority(entry), /bare host\[:port\] authority/u, JSON.stringify(entry))
  }
})

test('the login base trust gate accepts loopback, bindHost and trustedHosts only', () => {
  const policy = { bindHost: '192.168.1.4', trustedHosts: ['proxy.example', 'explicit.example:8443'] }
  for (const url of [
    'http://localhost:3081/',
    'http://127.0.0.1:3081/',
    'http://[::1]:3081/',
    'http://192.168.1.4:9999/',
    'https://proxy.example/ui/',
    'https://explicit.example:8443/',
  ]) {
    assert.equal(isTrustedBaseUrl(new URL(url), policy, 'http:'), true, url)
  }
  for (const url of [
    'https://untrusted.example/',
    'https://explicit.example:8444/',
    'https://explicit.example/',
    'https://192.168.1.5/',
  ]) {
    assert.equal(isTrustedBaseUrl(new URL(url), policy, 'http:'), false, url)
  }
})

test('explicit trustedHosts ports follow the listener-protocol fence, not the base URL scheme', () => {
  const loopbackBind = '127.0.0.1'
  const httpsPolicy = (trustedHosts: readonly string[]) => ({ bindHost: loopbackBind, trustedHosts })
  assert.equal(
    isTrustedBaseUrl(new URL('https://example.com/'), httpsPolicy(['example.com:443']), 'http:'),
    false,
    'a plaintext Host cannot honor the explicit https-port entry example.com:443',
  )
  assert.equal(
    isTrustedBaseUrl(new URL('https://example.com/'), httpsPolicy(['example.com']), 'http:'),
    true,
    'the port-less entry is the plaintext reverse-proxy trust form',
  )
  assert.equal(
    isTrustedBaseUrl(new URL('http://example.com/'), httpsPolicy(['example.com:443']), 'http:'),
    false,
    'http://example.com/ must not match the https-port entry example.com:443',
  )
  assert.equal(
    isTrustedBaseUrl(new URL('http://example.com/'), httpsPolicy(['example.com:80']), 'http:'),
    true,
    'the default http port stays trusted by example.com:80',
  )
  assert.equal(
    isTrustedBaseUrl(new URL('https://example.com/'), httpsPolicy(['example.com:443']), 'https:'),
    true,
    'with an https listener the explicit 443 entry matches (same protocol both sides)',
  )
  assert.equal(
    isTrustedBaseUrl(new URL('https://example.com/'), httpsPolicy(['example.com:80']), 'http:'),
    true,
    'probed upstream fence: listener http treats example.com:80 as the default http port for Host example.com',
  )
  assert.equal(
    isTrustedBaseUrl(new URL('ftp://127.0.0.1/'), httpsPolicy(['example.com']), 'http:'),
    false,
    'a non-http(s) protocol is refused even for a loopback hostname',
  )
})

test('advertised base uses publicUrl when set and otherwise the bound origin', () => {
  assert.equal(
    resolveAdvertisedBaseUrl({ bindOrigin: 'http://127.0.0.1:3081', publicUrl: 'https://proxy.example/ui' }),
    'https://proxy.example/ui/',
  )
  assert.equal(
    resolveAdvertisedBaseUrl({ bindOrigin: 'http://[::1]:3081', publicUrl: '' }),
    'http://[::1]:3081/',
  )
  assert.throws(
    () => resolveAdvertisedBaseUrl({ bindOrigin: 'http://0.0.0.0:3081', publicUrl: '' }),
    /canonical plaintext bind origin/u,
  )
})

test('reachability reflects the effective public URL and bind address', () => {
  assert.equal(resolveReachability('127.0.0.1', ''), 'local-only')
  assert.equal(resolveReachability('::1', ''), 'local-only')
  assert.equal(resolveReachability('192.168.1.4', ''), 'lan-direct')
  assert.equal(resolveReachability('192.168.1.4', 'https://proxy.example/ui/'), 'public-url')
  assert.equal(resolveReachability('127.0.0.1', 'https://proxy.example/ui/'), 'public-url')
  assert.equal(isLoopbackBindHost('127.1.2.3'), true)
  assert.equal(isLoopbackBindHost('192.168.1.4'), false)
})

test('publicUrl is never auto-trusted: the Q1 warning names the host when untrusted', () => {
  assert.equal(publicUrlTrustWarning({ bindHost: '127.0.0.1', publicUrl: '', trustedHosts: [] }), undefined)
  assert.equal(publicUrlTrustWarning({
    bindHost: '127.0.0.1', publicUrl: 'http://127.0.0.1:3081/', trustedHosts: [],
  }), undefined)
  assert.equal(publicUrlTrustWarning({
    bindHost: '192.168.1.4', publicUrl: 'http://192.168.1.4:3081/', trustedHosts: [],
  }), undefined)
  assert.equal(publicUrlTrustWarning({
    bindHost: '127.0.0.1', publicUrl: 'https://proxy.example/ui/', trustedHosts: ['proxy.example'],
  }), undefined)
  const warning = publicUrlTrustWarning({
    bindHost: '127.0.0.1', publicUrl: 'https://proxy.example/ui/', trustedHosts: [],
  })
  assert.match(warning ?? '', /proxy\.example/u)
  assert.match(warning ?? '', /trustedHosts/u)
  assert.match(warning ?? '', /never added automatically/u)
  assert.match(publicUrlTrustWarning({
    bindHost: '127.0.0.1', publicUrl: 'https://example.com/', trustedHosts: ['example.com:443'],
  }) ?? '', /example\.com/u, 'the wrong explicit port cannot silence the Q1 warning')
  assert.equal(publicUrlTrustWarning({
    bindHost: '127.0.0.1', publicUrl: 'https://example.com/', trustedHosts: ['example.com'],
  }), undefined)
  assert.equal(publicUrlTrustWarning({
    bindHost: '127.0.0.1',
    publicUrl: 'https://example.com/',
    trustedHosts: ['example.com:443'],
    protocol: 'https:',
  }), undefined, 'an explicit https listener trusts the explicit 443 entry')
})

test('Q2 advises a fixed port only for the LAN + auto combination', () => {
  assert.match(lanAutoPortAdvisory({ bindHost: '192.168.1.4', port: 'auto' }) ?? '', /fixed port/u)
  assert.equal(lanAutoPortAdvisory({ bindHost: '127.0.0.1', port: 'auto' }), undefined)
  assert.equal(lanAutoPortAdvisory({ bindHost: '192.168.1.4', port: 3081 }), undefined)
})
