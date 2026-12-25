/**
 * The headless remote CLI runner (`remote status` / `remote link`): the real
 * authenticated-request boundary against a real local HTTP listener, the fixed
 * stdout/stderr/exit contract, the currentness fences and the zero-secret
 * status diagnostics.
 *
 * Evidence level: structural + real loopback HTTP. The real backed
 * Host/Connection/admission lane and the packed no-headless CLI proof are
 * separate lanes.
 *
 * @module @xmoon76/dsh-pi-tui/local-remote-control.vitest
 */

import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { createServer, type IncomingHttpHeaders, type Server } from 'node:http'
import { join } from 'node:path'
import { test, type TestContext } from 'vitest'
import { testLifecycle } from '../support/temp-lifecycle.ts'
import {
  inspectInstalledProfileScope,
  LOCAL_PROTOCOL,
  LocalScopeError,
  materializeBuild,
  type LocalScope,
} from '../../src/app/remote-process/local-scope.ts'
import type { DaemonControlProfile } from '../../src/app/remote-process/local-daemon-control.ts'
import {
  runLocalRemoteControl,
  type LocalRemoteControlDeps,
} from '../../src/app/remote-process/local-remote-control.ts'
import type { LinuxLocalInstanceRecord, VerifiedLocalHost } from '../../src/app/remote-process/local-discovery.ts'
import { LOCAL_REMOTE_CONTROL_ROUTE } from '../../src/app/remote-process/local-remote-control-route.ts'
import type { PiTuiRemoteAccessStatus } from '../../src/runtime/remote/pi-tui-remote-access-contract.ts'

const UUID = '11111111-1111-4111-8111-111111111111'
const OTHER_UUID = '22222222-2222-4222-8222-222222222222'
const DSH_VERSION = '0.3.0-rc.5'

interface Fixture {
  readonly profile: DaemonControlProfile
  readonly scope: LocalScope
}

function fixture(t: TestContext): Fixture {
  const root = testLifecycle({ after: t.onTestFinished }).tempDir('pr3b-remote-control-')
  const home = join(root, 'dsh-home')
  const profileDir = join(root, 'profiles', 'pi-tui')
  const packageRoot = join(root, 'package')
  const anchor = join(root, 'dsh', 'package.json')
  mkdirSync(home, { recursive: true, mode: 0o700 })
  mkdirSync(profileDir, { recursive: true, mode: 0o700 })
  mkdirSync(join(packageRoot, 'dist'), { recursive: true, mode: 0o700 })
  mkdirSync(join(root, 'dsh'), { recursive: true, mode: 0o700 })
  writeFileSync(join(packageRoot, 'package.json'), `${JSON.stringify({ name: '@xmoon76/dsh-pi-tui', version: '0.7.0' })}\n`)
  writeFileSync(join(packageRoot, 'dist', 'index.mjs'), 'export {}\n')
  writeFileSync(anchor, `${JSON.stringify({ name: '@deepseek-ai/dsh', version: DSH_VERSION })}\n`)
  const profile: DaemonControlProfile = {
    name: 'pi-tui',
    dir: profileDir,
    home,
    installAnchor: anchor,
    packageRoot,
    dshVersion: DSH_VERSION,
  }
  const scope = materializeBuild(
    inspectInstalledProfileScope({ dshHome: home, profileDir, packageRoot, dshVersion: DSH_VERSION }),
    packageRoot,
  )
  return { profile, scope }
}

function recordOf(scope: LocalScope, origin: string, overrides: Partial<LinuxLocalInstanceRecord> = {}): LinuxLocalInstanceRecord {
  return {
    schema: 1,
    scopeId: scope.scopeId,
    profileRealpath: scope.profileRealpath,
    instanceId: UUID,
    hostPid: 4242,
    hostStarttime: '12345',
    origin,
    protocol: LOCAL_PROTOCOL,
    bundleVersion: scope.bundleVersion,
    dshVersion: scope.dshVersion,
    buildId: scope.buildId,
    ...overrides,
  }
}

interface HttpCall {
  readonly method: string
  readonly path: string
  readonly headers: IncomingHttpHeaders
  readonly body: string
}

interface HttpReply {
  readonly status: number
  readonly body: string
  readonly contentType?: string
  readonly cacheControl?: string
  /** Destroy the socket without a response. */
  readonly drop?: boolean
}

interface LocalServer {
  readonly origin: string
  readonly calls: HttpCall[]
  setReply(reply: HttpReply): void
}

function startServer(t: TestContext, initial: HttpReply): Promise<LocalServer> {
  let reply = initial
  const calls: HttpCall[] = []
  const server: Server = createServer((request, response) => {
    let body = ''
    request.setEncoding('utf8')
    request.on('data', chunk => { body += chunk })
    request.on('end', () => {
      calls.push({ method: request.method ?? '', path: request.url ?? '', headers: request.headers, body })
      if (reply.drop === true) {
        request.socket.destroy()
        return
      }
      response.writeHead(reply.status, {
        'content-type': reply.contentType ?? 'application/json',
        'cache-control': reply.cacheControl ?? 'no-store',
      })
      response.end(reply.body)
    })
  })
  t.onTestFinished(() => new Promise<void>((resolve, reject) => {
    server.close(error => { if (error !== undefined) reject(error); else resolve() })
  }))
  return new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      if (address === null || typeof address === 'string') {
        reject(new Error('the test server did not bind a TCP address'))
        return
      }
      resolve({
        origin: `http://127.0.0.1:${String(address.port)}`,
        calls,
        setReply(next) { reply = next },
      })
    })
  })
}

function statusOf(overrides: Partial<PiTuiRemoteAccessStatus> = {}): PiTuiRemoteAccessStatus {
  return {
    bindHost: '127.0.0.1',
    port: 4517,
    listenOrigin: 'http://127.0.0.1:4517',
    publicUrl: '',
    trustedHosts: [],
    advertisedBaseUrl: 'http://127.0.0.1:4517/',
    reachability: 'local-only',
    webserverOverridden: false,
    ...overrides,
  }
}

function statusReply(instanceId: string, status: PiTuiRemoteAccessStatus): HttpReply {
  return { status: 200, body: JSON.stringify({ schema: 1, instanceId, status }) }
}

function linkReply(instanceId: string, url: string, advertisedBaseUrl: string): HttpReply {
  return { status: 200, body: JSON.stringify({ schema: 1, instanceId, url, advertisedBaseUrl }) }
}

interface RunOptions {
  readonly current?: () => LinuxLocalInstanceRecord | undefined
  readonly authenticate?: LocalRemoteControlDeps['authenticate']
  readonly deps?: Partial<LocalRemoteControlDeps>
}

async function run(
  fx: Fixture,
  record: LinuxLocalInstanceRecord,
  verb: 'status' | 'link',
  options: RunOptions = {},
) {
  const verified: VerifiedLocalHost = { record, cookie: 'signed-cookie', identity: record }
  return await runLocalRemoteControl({ verb }, fx.profile, {
    platform: 'linux',
    readRecord: options.current ?? (() => record),
    inspectProcess: () => 'alive',
    authenticate: options.authenticate ?? (async () => verified),
    assertKernelIdentity: () => {},
    ...options.deps,
  })
}

function assertSingleLine(text: string): void {
  assert.match(text, /^[^\n]*\n$/u, `expected exactly one line, got ${JSON.stringify(text)}`)
}

// ── status diagnostics ─────────────────────────────────────────────────────

test('status prints the live diagnostics, Q1/Q2/plaintext warnings and restart reminder with zero secret', async (t) => {
  const fx = fixture(t)
  const server = await startServer(t, statusReply(UUID, statusOf()))
  const status = statusOf({
    bindHost: '192.168.1.20',
    port: 3081,
    listenOrigin: 'http://192.168.1.20:3081',
    publicUrl: 'https://proxy.example/ui/',
    trustedHosts: [],
    advertisedBaseUrl: 'http://192.168.1.20:3081/',
    reachability: 'lan-direct',
  })
  server.setReply(statusReply(UUID, status))
  const result = await run(fx, recordOf(fx.scope, server.origin), 'status')
  assert.equal(result.code, 0)
  assert.equal(result.stderr, '')
  const lines = result.stdout.split('\n')
  assert.ok(lines.includes('reachability=lan-direct'))
  assert.ok(lines.includes('bind-host=192.168.1.20'))
  assert.ok(lines.includes('port=3081'))
  assert.ok(lines.includes('listen-origin=http://192.168.1.20:3081'))
  assert.ok(lines.includes('public-url=https://proxy.example/ui/'))
  assert.ok(lines.includes('trusted-hosts=(none)'))
  assert.ok(lines.includes('advertised-base-url=http://192.168.1.20:3081/'))
  assert.ok(lines.includes('webserver-overridden=false'))
  assert.match(result.stdout, /warning=Plain HTTP on a non-loopback address: .*unencrypted/u)
  assert.match(result.stdout, /warning=publicUrl host proxy\.example is not trusted by loopback, bindHost or trustedHosts/u)
  assert.match(result.stdout, /advisory=If the next Host start uses port "auto": LAN direct connections with port "auto".*fixed port/u)
  assert.match(result.stdout, /daemon port$/mu)
  assert.match(result.stdout, /note=.*next Host start only.*daemon restart/u)
  assert.doesNotMatch(result.stdout, /token|query=/iu)
  assert.equal(server.calls.length, 1)
  assert.equal(server.calls[0].method, 'POST')
  assert.equal(server.calls[0].path, LOCAL_REMOTE_CONTROL_ROUTE)
  assert.equal(server.calls[0].headers.cookie, 'signed-cookie')
  assert.deepEqual(JSON.parse(server.calls[0].body), { schema: 1, instanceId: UUID, op: 'status' })
})

test('status for a local-only loopback Host has no warnings and no advisory', async (t) => {
  const fx = fixture(t)
  const server = await startServer(t, statusReply(UUID, statusOf()))
  const result = await run(fx, recordOf(fx.scope, server.origin), 'status')
  assert.equal(result.code, 0)
  assert.equal(result.stderr, '')
  assert.match(result.stdout, /^reachability=local-only$/mu)
  assert.match(result.stdout, /^public-url=\(none\)$/mu)
  assert.match(result.stdout, /^trusted-hosts=\(none\)$/mu)
  assert.doesNotMatch(result.stdout, /^(?:warning|advisory)=/mu)
})

test('status reports webserverOverridden and skips the LAN auto-port advisory it owns', async (t) => {
  const fx = fixture(t)
  const server = await startServer(t, statusReply(UUID, statusOf({
    bindHost: '192.168.1.20',
    port: 3081,
    listenOrigin: 'http://192.168.1.20:3081',
    advertisedBaseUrl: 'http://192.168.1.20:3081/',
    reachability: 'lan-direct',
    webserverOverridden: true,
  })))
  const result = await run(fx, recordOf(fx.scope, server.origin), 'status')
  assert.equal(result.code, 0)
  assert.match(result.stdout, /^webserver-overridden=true$/mu)
  assert.doesNotMatch(result.stdout, /^advisory=/mu)
  assert.match(result.stdout, /^warning=Plain HTTP on a non-loopback address:/mu)
})

test('status with a trusted publicUrl has no Q1 warning and no plaintext warning for HTTPS', async (t) => {
  const fx = fixture(t)
  const server = await startServer(t, statusReply(UUID, statusOf({
    bindHost: '127.0.0.1',
    publicUrl: 'https://proxy.example/ui/',
    trustedHosts: ['proxy.example'],
    advertisedBaseUrl: 'https://proxy.example/ui/',
    reachability: 'public-url',
  })))
  const result = await run(fx, recordOf(fx.scope, server.origin), 'status')
  assert.equal(result.code, 0)
  assert.doesNotMatch(result.stdout, /^(?:warning|advisory)=/mu)
})

test('status fails closed on a malformed status object instead of leaking its fields', async (t) => {
  const fx = fixture(t)
  const server = await startServer(t, {
    status: 200,
    body: JSON.stringify({ schema: 1, instanceId: UUID, status: { ...statusOf(), token: 'secret-token' } }),
  })
  const result = await run(fx, recordOf(fx.scope, server.origin), 'status')
  assert.equal(result.code, 4)
  assert.equal(result.stdout, '')
  assert.match(result.stderr, /^dsh-pi-tui remote: REMOTE_CLI_UNAVAILABLE: /u)
  assert.doesNotMatch(result.stderr, /secret-token|token=/u)
})

for (const status of [401, 403] as const) {
  test(`status ${status} is HOST_AUTH_FAILED with exit 3`, async (t) => {
    const fx = fixture(t)
    const server = await startServer(t, { status, body: '{}' })
    const result = await run(fx, recordOf(fx.scope, server.origin), 'status')
    assert.equal(result.code, 3)
    assert.equal(result.stdout, '')
    assert.match(result.stderr, /^dsh-pi-tui remote: HOST_AUTH_FAILED: /u)
  })
}

test('status 404 is REMOTE_CLI_UNAVAILABLE with exit 4 (old Host build)', async (t) => {
  const fx = fixture(t)
  const server = await startServer(t, { status: 404, body: 'not found', contentType: 'text/plain' })
  const result = await run(fx, recordOf(fx.scope, server.origin), 'status')
  assert.equal(result.code, 4)
  assert.equal(result.stdout, '')
  assert.match(result.stderr, /^dsh-pi-tui remote: REMOTE_CLI_UNAVAILABLE: /u)
})

test('status proves the reply instance and the same-scope kernel after the reply', async (t) => {
  const fx = fixture(t)
  const server = await startServer(t, statusReply(UUID, statusOf()))
  const record = recordOf(fx.scope, server.origin)
  server.setReply(statusReply(OTHER_UUID, statusOf()))
  const mismatch = await run(fx, record, 'status')
  assert.equal(mismatch.code, 3)
  assert.equal(mismatch.stdout, '')
  assert.match(mismatch.stderr, /^dsh-pi-tui remote: HOST_IDENTITY_REFUSED: /u)

  server.setReply(statusReply(UUID, statusOf()))
  const replacement = recordOf(fx.scope, server.origin, { instanceId: OTHER_UUID })
  let reads = 0
  const replaced = await run(fx, record, 'status', {
    current: () => { reads += 1; return reads === 1 ? record : replacement },
  })
  assert.equal(replaced.code, 3)
  assert.equal(replaced.stdout, '')
  assert.match(replaced.stderr, /^dsh-pi-tui remote: HOST_IDENTITY_REFUSED: /u)

  const kernelDrift = await run(fx, record, 'status', {
    deps: {
      assertKernelIdentity: () => {
        throw Object.assign(new Error('the recorded kernel identity changed'), { code: 'HOST_IDENTITY_MISMATCH' })
      },
    },
  })
  assert.equal(kernelDrift.code, 3)
  assert.equal(kernelDrift.stdout, '')
  assert.match(kernelDrift.stderr, /^dsh-pi-tui remote: HOST_IDENTITY_REFUSED: /u)
})

test('status never turns a missing/dead/unverifiable Host into a success and starts no Host', async (t) => {
  const fx = fixture(t)
  let authenticated = 0
  const missing = await runLocalRemoteControl({ verb: 'status' }, fx.profile, {
    platform: 'linux',
    readRecord: () => undefined,
    inspectProcess: () => 'dead',
    authenticate: async () => { authenticated += 1; throw new Error('must not authenticate') },
  })
  assert.equal(missing.code, 3)
  assert.equal(missing.stdout, '')
  assert.match(missing.stderr, /^dsh-pi-tui remote: HOST_NOT_RUNNING: /u)
  assert.match(missing.stderr, /dsh --profile pi-tui daemon start/u)
  assert.equal(authenticated, 0)

  const record = recordOf(fx.scope, 'http://127.0.0.1:1')
  const dead = await runLocalRemoteControl({ verb: 'status' }, fx.profile, {
    platform: 'linux',
    readRecord: () => record,
    inspectProcess: () => 'dead',
    authenticate: async () => { authenticated += 1; throw new Error('must not authenticate') },
  })
  assert.equal(dead.code, 3)
  assert.match(dead.stderr, /HOST_NOT_RUNNING/u)
  assert.equal(authenticated, 0)

  const incompatible = await run(fx, recordOf(fx.scope, 'http://127.0.0.1:1', {
    protocol: 'dsh-pi-tui/local/1' as typeof LOCAL_PROTOCOL,
  }), 'status')
  assert.equal(incompatible.code, 3)
  assert.match(incompatible.stderr, /HOST_IDENTITY_REFUSED/u)

  const authFailed = await run(fx, record, 'status', {
    authenticate: async () => { throw new LocalScopeError('HOST_AUTH_FAILED', 'the cookie was rejected') },
  })
  assert.equal(authFailed.code, 3)
  assert.match(authFailed.stderr, /HOST_AUTH_FAILED/u)

  const unsupported = await runLocalRemoteControl({ verb: 'status' }, fx.profile, { platform: 'aix' })
  assert.equal(unsupported.code, 3)
  assert.match(unsupported.stderr, /UNSUPPORTED_PLATFORM/u)
})

for (const verb of ['status', 'link'] as const) {
  test(`a live Host whose ${verb} request produces no response is REMOTE_CLI_UNAVAILABLE, never HOST_NOT_RUNNING`, async (t) => {
    const fx = fixture(t)
    const server = await startServer(t, { status: 0, body: '', drop: true })
    const result = await run(fx, recordOf(fx.scope, server.origin), verb)
    assert.equal(result.code, 4)
    assert.equal(result.stdout, '')
    assert.match(result.stderr, /^dsh-pi-tui remote: REMOTE_CLI_UNAVAILABLE: /u)
    assert.doesNotMatch(result.stderr, /HOST_NOT_RUNNING/u)
  })
}

test('a read failure with a freshly dead Host is HOST_NOT_RUNNING and with a replaced instance is HOST_IDENTITY_REFUSED', async (t) => {
  const fx = fixture(t)
  const server = await startServer(t, { status: 0, body: '', drop: true })
  const record = recordOf(fx.scope, server.origin)
  let inspections = 0
  const dead = await run(fx, record, 'status', {
    deps: {
      inspectProcess: () => {
        inspections += 1
        return inspections === 1 ? 'alive' : 'dead'
      },
    },
  })
  assert.equal(dead.code, 3)
  assert.match(dead.stderr, /^dsh-pi-tui remote: HOST_NOT_RUNNING: /u)

  const replacement = recordOf(fx.scope, server.origin, { instanceId: OTHER_UUID })
  let reads = 0
  const replaced = await run(fx, record, 'status', {
    current: () => { reads += 1; return reads === 1 ? record : replacement },
  })
  assert.equal(replaced.code, 3)
  assert.match(replaced.stderr, /^dsh-pi-tui remote: HOST_IDENTITY_REFUSED: /u)
})

// ── link ───────────────────────────────────────────────────────────────────

test('link prints exactly the authenticated URL to stdout and posts op=link (Web OFF path)', async (t) => {
  const fx = fixture(t)
  const server = await startServer(t, statusReply(UUID, statusOf()))
  const url = `${server.origin}/?token=opaque-token`
  server.setReply(linkReply(UUID, url, `${server.origin}/`))
  const record = recordOf(fx.scope, server.origin)
  const result = await run(fx, record, 'link')
  assert.deepEqual(result, { code: 0, stdout: `${url}\n`, stderr: '' })
  assertSingleLine(result.stdout)
  assert.equal(server.calls.length, 1)
  assert.equal(server.calls[0].method, 'POST')
  assert.equal(server.calls[0].path, LOCAL_REMOTE_CONTROL_ROUTE)
  assert.equal(server.calls[0].headers.cookie, 'signed-cookie')
  assert.deepEqual(JSON.parse(server.calls[0].body), { schema: 1, instanceId: UUID, op: 'link' })
})

test('link validates the returned URL against the advertised base origin and full entry path', async (t) => {
  const fx = fixture(t)
  const advertisedBaseUrl = 'https://proxy.example/ui/'
  const valid = `${advertisedBaseUrl}?token=super-secret-token`
  const server = await startServer(t, linkReply(UUID, valid, advertisedBaseUrl))
  const record = recordOf(fx.scope, server.origin)
  const ok = await run(fx, record, 'link')
  assert.deepEqual(ok, { code: 0, stdout: `${valid}\n`, stderr: '' })

  for (const badUrl of [
    'https://proxy.example/?token=super-secret-token',
    'https://proxy.example/ui/other?token=super-secret-token',
    'https://proxy.example.evil/ui/?token=super-secret-token',
    'https://proxy.example/ui/?token=super-secret-token&extra=y',
    'https://proxy.example/ui/?token=',
    'https://proxy.example/ui/?token=a&token=b',
    `${valid}#frag`,
    'https://user:pass@proxy.example/ui/?token=super-secret-token',
    'http://proxy.example/ui/?token=super-secret-token',
  ]) {
    server.setReply(linkReply(UUID, badUrl, advertisedBaseUrl))
    const result = await run(fx, record, 'link')
    assert.equal(result.code, 4, badUrl)
    assert.equal(result.stdout, '', badUrl)
    assert.match(result.stderr, /^dsh-pi-tui remote: REMOTE_CLI_UNAVAILABLE: /u, badUrl)
    assert.doesNotMatch(result.stderr, /super-secret-token|token=/u, badUrl)
  }
  assert.equal(server.calls.every(call => call.method === 'POST'), true)
})

test('link fails closed when the Host is replaced after the reply and on a 401', async (t) => {
  const fx = fixture(t)
  const server = await startServer(t, { status: 500, body: '{}' })
  server.setReply(linkReply(UUID, `${server.origin}/?token=x`, `${server.origin}/`))
  const record = recordOf(fx.scope, server.origin)
  const replacement = recordOf(fx.scope, server.origin, { instanceId: OTHER_UUID })
  let reads = 0
  const replaced = await run(fx, record, 'link', {
    current: () => { reads += 1; return reads === 1 ? record : replacement },
  })
  assert.equal(replaced.code, 3)
  assert.equal(replaced.stdout, '')
  assert.match(replaced.stderr, /^dsh-pi-tui remote: HOST_IDENTITY_REFUSED: /u)

  server.setReply({ status: 401, body: '{}' })
  const unauthorized = await run(fx, record, 'link')
  assert.equal(unauthorized.code, 3)
  assert.equal(unauthorized.stdout, '')
  assert.match(unauthorized.stderr, /^dsh-pi-tui remote: HOST_AUTH_FAILED: /u)
})

test('link fails closed on a missing Host without authenticating or spawning one', async (t) => {
  const fx = fixture(t)
  let authenticated = 0
  const result = await runLocalRemoteControl({ verb: 'link' }, fx.profile, {
    platform: 'linux',
    readRecord: () => undefined,
    inspectProcess: () => 'dead',
    authenticate: async () => { authenticated += 1; throw new Error('must not authenticate') },
  })
  assert.equal(result.code, 3)
  assert.equal(result.stdout, '')
  assert.match(result.stderr, /HOST_NOT_RUNNING/u)
  assert.equal(authenticated, 0)
})
