/**
 * Remote TUI authentication and background renewal contracts: cache precheck
 * 401/403 split, cross-host credential refusal, non-echo TTY restoration,
 * strict Set-Cookie parsing, segmented timers, conditional cache updates and
 * secret-free diagnostics.
 *
 * @module @xmoon76/dsh-pi-tui/test/app/remote-auth
 */

import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test, vi } from 'vitest'
import { testLifecycle } from '../support/temp-lifecycle.ts'
import { LOCAL_PROTOCOL } from '../../src/app/remote-process/local-scope.ts'
import {
  authenticateRemoteClient,
  createRemoteRenewalController,
  extractRemoteLoginCookie,
  parseRemoteCredentialInput,
  readHiddenTerminalLine,
  RemoteAuthFailureError,
  RemoteCookieAuthority,
  RemoteCredentialInputError,
  RemoteLoginCancelledError,
  remotePlaintextHttpWarning,
  sanitizeRemoteAuthText,
} from '../../src/app/remote-process/remote-auth.ts'
import {
  createRemoteCredentialStore,
  RemoteCredentialStoreError,
} from '../../src/app/remote-process/remote-credential-store.ts'

const ANCHOR = fileURLToPath(new URL('../../package.json', import.meta.url))
const DSH_VERSION = '0.3.0-rc.5'
const BASE = 'http://127.0.0.1:3081/'
const MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000
const IDENTITY = {
  schema: 1 as const,
  protocol: LOCAL_PROTOCOL,
  instanceId: '00000000-0000-4000-8000-000000000001',
  bundleVersion: '0.7.0',
  dshVersion: DSH_VERSION,
  buildId: 'a'.repeat(64),
  hostPlatform: 'linux' as const,
  advertisedBaseUrl: BASE,
}
const SCOPE_ID = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef'
const IDENTITY_V2 = {
  schema: 2 as const,
  protocol: LOCAL_PROTOCOL,
  instanceId: IDENTITY.instanceId,
  bundleVersion: IDENTITY.bundleVersion,
  dshVersion: DSH_VERSION,
  buildId: IDENTITY.buildId,
  hostPlatform: 'linux' as const,
  advertisedBaseUrl: BASE,
  scopeId: SCOPE_ID,
}

class FakeTty extends EventEmitter {
  isTTY = true
  isRaw = false
  paused = false
  readonly rawCalls: boolean[] = []
  setRawMode(value: boolean): void {
    this.rawCalls.push(value)
    this.isRaw = value
  }
  pause(): void { this.paused = true }
  resume(): void { this.paused = false }
}

class CaptureSink {
  text = ''
  write(text: string): boolean {
    this.text += text
    return true
  }
}

async function waitFor(predicate: () => boolean, label: string, maxTurns = 400): Promise<void> {
  for (let index = 0; index < maxTurns; index += 1) {
    if (predicate()) return
    await new Promise<void>(resolve => setImmediate(resolve))
  }
  throw new Error(`timed out waiting for ${label}`)
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  })
}

function loginResponse(cookie: string, status = 303): Response {
  return new Response(null, {
    status,
    headers: {
      location: './',
      'cache-control': 'no-store',
      'set-cookie': cookie,
    },
  })
}

function seedFields(cookie: string, now = Date.now(), maxAgeMs = MAX_AGE_MS) {
  return { cookie, expiresAtMs: now + maxAgeMs, maxAgeMs, updatedAtMs: now }
}

test('Set-Cookie parsing accepts a persistent non-Secure cookie and skips deletions', () => {
  const now = 1_700_000_000_000
  const headers = new Headers()
  headers.append('set-cookie', 'other=; Max-Age=0; Path=/')
  headers.append('set-cookie', 'dsh-auth=abc.def; Max-Age=3600; Path=/; HttpOnly; SameSite=Strict')
  const fields = extractRemoteLoginCookie(headers, now)
  assert.deepEqual(fields, {
    cookie: 'dsh-auth=abc.def',
    expiresAtMs: now + 3_600_000,
    maxAgeMs: 3_600_000,
    updatedAtMs: now,
  })

  const secureHeaders = new Headers({ 'set-cookie': 'dsh-auth=xyz; Max-Age=120; Secure; Path=/' })
  assert.equal(extractRemoteLoginCookie(secureHeaders, now)?.cookie, 'dsh-auth=xyz')

  const expiresHeaders = new Headers({
    'set-cookie': `dsh-auth=exp; Expires=${new Date(now + 500_000).toUTCString()}; Path=/`,
  })
  assert.equal(extractRemoteLoginCookie(expiresHeaders, now)?.maxAgeMs, 500_000)

  for (const headers of [
    new Headers({ 'set-cookie': 'dsh-auth=gone; Max-Age=0; Path=/' }),
    new Headers({ 'set-cookie': 'dsh-auth=negative; Max-Age=-1; Path=/' }),
    new Headers({ 'set-cookie': 'dsh-auth=; Max-Age=3600; Path=/' }),
    new Headers({ 'set-cookie': 'dsh-auth=session; Path=/' }),
  ]) {
    assert.equal(extractRemoteLoginCookie(headers, now), undefined)
  }
})

test('plaintext non-loopback HTTP warns without color, while loopback and HTTPS stay silent', () => {
  const warning = remotePlaintextHttpWarning('http://192.168.1.20:3081/')
  assert.match(warning ?? '', /plaintext HTTP/u)
  assert.match(warning ?? '', /HTTPS reverse proxy|Tailscale Serve|tunnel/u)
  assert.doesNotMatch(warning ?? '', /\x1b\[/u, 'the warning carries no color escapes')
  assert.equal(remotePlaintextHttpWarning('http://127.0.0.1:3081/'), undefined)
  assert.equal(remotePlaintextHttpWarning('http://[::1]:3081/'), undefined)
  assert.equal(remotePlaintextHttpWarning('https://192.168.1.20/'), undefined)
})

test('a cross-host pasted login link is refused before any network call or echo', async () => {
  const tty = new FakeTty()
  const stderr = new CaptureSink()
  let fetchCalls = 0
  const auth = authenticateRemoteClient({
    dshAnchor: ANCHOR,
    dshVersion: DSH_VERSION,
    baseUrl: BASE,
    policy: 'tui',
    dshHome: join('/nonexistent-remote-auth-root', 'home'),
    store: await createRemoteCredentialStore({ dshAnchor: ANCHOR, dshHome: join('/nonexistent-remote-auth-root', 'home') }),
    stdin: tty,
    stderr,
    fetch: async () => { fetchCalls += 1; throw new Error('network must not be reached') },
  })
  await waitFor(() => tty.listenerCount('data') > 0, 'credential prompt')
  tty.emit('data', 'http://other-host:3081/?token=super-secret-token\r')
  await assert.rejects(auth, RemoteCredentialInputError)
  assert.equal(fetchCalls, 0, 'no cross-host token exchange was attempted')
  assert.doesNotMatch(stderr.text, /super-secret-token|other-host/u)
  assert.equal(tty.rawCalls[0], true)
  assert.equal(tty.rawCalls.at(-1), false)
})

test('credential precheck 401 enters interactive login and conditionally replaces the cache', async t => {
  const life = testLifecycle({ after: t.onTestFinished })
  const home = life.tempDir('remote-auth-401-')
  const store = await createRemoteCredentialStore({ dshAnchor: ANCHOR, dshHome: home })
  const initial = await store.commit({ baseUrl: BASE, expected: { kind: 'absent' }, fields: seedFields('dsh-auth=old') })
  assert.equal(initial.saved, true)
  const initialRevision = initial.saved ? initial.entry.revision : ''
  const tty = new FakeTty()
  const stderr = new CaptureSink()
  const calls: Array<{ url: string; cookie: string | undefined; token: string | undefined }> = []
  const fetchImpl: typeof fetch = async (input, init) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
    const headers = new Headers(init?.headers)
    const cookie = headers.get('cookie') ?? undefined
    calls.push({ url: url.href, cookie, token: url.searchParams.get('token') ?? undefined })
    if (url.pathname === '/api/pi-tui.remote-host') {
      if (cookie === 'dsh-auth=old') return new Response(null, { status: 401 })
      if (cookie === 'dsh-auth=new.2') return jsonResponse(IDENTITY)
      return new Response(null, { status: 401 })
    }
    if (url.searchParams.get('token') === 'pasted-launch-token') {
      return loginResponse('dsh-auth=new.2; Max-Age=2592000; Path=/; HttpOnly; SameSite=Strict')
    }
    return new Response(null, { status: 400 })
  }
  const authPromise = authenticateRemoteClient({
    dshAnchor: ANCHOR,
    dshVersion: DSH_VERSION,
    baseUrl: BASE,
    policy: 'tui',
    store,
    dshHome: home,
    stdin: tty,
    stderr,
    fetch: fetchImpl,
  })
  await waitFor(() => tty.listenerCount('data') > 0, 'credential prompt after 401')
  tty.emit('data', Buffer.from('pasted-launch-token\r'))
  const session = await authPromise
  assert.equal(session.identity.instanceId, IDENTITY.instanceId)
  assert.equal(session.cookieSource.current().cookie, 'dsh-auth=new.2')
  assert.equal(session.cookieSource.current().revision, 1)
  assert.equal(calls[0]?.cookie, 'dsh-auth=old', 'the cache precheck used the cached cookie')
  assert.equal(calls[1]?.token, 'pasted-launch-token', 'the login exchange happened exactly once')
  assert.equal(calls[2]?.cookie, 'dsh-auth=new.2', 'the post-exchange identity probe used the new cookie')
  assert.equal(calls.length, 3)
  const stored = await store.read(BASE)
  assert.ok(stored !== undefined)
  assert.equal(stored.cookie, 'dsh-auth=new.2')
  assert.notEqual(stored.revision, initialRevision)
  assert.equal(session.ownedCacheRevision, stored.revision)
  assert.equal(stderr.text.includes('\x1b[2K'), true, 'the prompt line is cleared when done')
  assert.equal(stderr.text.includes('pasted-launch-token') || stderr.text.includes('dsh-auth=new.2'), false)
  assert.deepEqual(tty.rawCalls, [true, false], 'raw mode is enabled for input and restored afterwards')
})

test('credential precheck 403 fails closed with no prompt, no exchange and no cache write', async t => {
  const life = testLifecycle({ after: t.onTestFinished })
  const home = life.tempDir('remote-auth-403-')
  const store = await createRemoteCredentialStore({ dshAnchor: ANCHOR, dshHome: home })
  const initial = await store.commit({ baseUrl: BASE, expected: { kind: 'absent' }, fields: seedFields('dsh-auth=old') })
  assert.equal(initial.saved, true)
  const before = readFileSync(join(home, 'pi-tui-remote', 'credentials.json'), 'utf8')
  const tty = new FakeTty()
  const stderr = new CaptureSink()
  let fetchCalls = 0
  await assert.rejects(
    authenticateRemoteClient({
      dshAnchor: ANCHOR,
      dshVersion: DSH_VERSION,
      baseUrl: BASE,
      policy: 'tui',
      store,
      dshHome: home,
      stdin: tty,
      stderr,
      fetch: async () => {
        fetchCalls += 1
        return new Response(null, { status: 403 })
      },
    }),
    (error: unknown) => error instanceof RemoteAuthFailureError
      && error.status === 403
      && error.kind === 'access-denied'
      && /trustedHosts/u.test(error.message)
      && /--relogin/u.test(error.message),
  )
  assert.equal(fetchCalls, 1, '403 never prompts or exchanges a token')
  assert.deepEqual(tty.rawCalls, [], 'the TTY is never put into credential mode')
  assert.equal(stderr.text, '', 'no login prompt is printed for a 403 refusal')
  assert.equal(readFileSync(join(home, 'pi-tui-remote', 'credentials.json'), 'utf8'), before, 'the cache is unchanged')
})

test('non-echo TTY input restores raw mode and clears the prompt on Ctrl+C and abort', async () => {
  for (const mode of ['ctrl-c', 'abort'] as const) {
    const tty = new FakeTty()
    const stderr = new CaptureSink()
    const controller = new AbortController()
    const pending = readHiddenTerminalLine({
      stdin: tty,
      stderr,
      ...(mode === 'abort' ? { signal: controller.signal } : {}),
      prompt: 'Paste secret: ',
    })
    await waitFor(() => tty.listenerCount('data') > 0, 'hidden read listener')
    if (mode === 'ctrl-c') tty.emit('data', 'top-secret\u0003')
    else controller.abort()
    await assert.rejects(pending, RemoteLoginCancelledError)
    assert.deepEqual(tty.rawCalls, [true, false], mode)
    assert.equal(tty.paused, true, mode)
    assert.equal(stderr.text.startsWith('Paste secret: '), true)
    assert.equal(stderr.text.includes('\x1b[2K'), true, 'clear-line sequence written')
    assert.equal(stderr.text.includes('top-secret'), false, 'typed characters are never echoed')
  }
})

test('a non-loopback plaintext Host prints the risk warning on the login prompt', async () => {
  const tty = new FakeTty()
  const stderr = new CaptureSink()
  const home = join('/nonexistent-plaintext-warning-root', 'home')
  const auth = authenticateRemoteClient({
    dshAnchor: ANCHOR,
    dshVersion: DSH_VERSION,
    baseUrl: 'http://192.168.1.99:3081/',
    policy: 'tui',
    dshHome: home,
    store: await createRemoteCredentialStore({ dshAnchor: ANCHOR, dshHome: home }),
    stdin: tty,
    stderr,
    fetch: async () => { throw new Error('unused') },
  })
  await waitFor(() => tty.listenerCount('data') > 0, 'plaintext prompt')
  tty.emit('data', '\u0003')
  await assert.rejects(auth, RemoteLoginCancelledError)
  assert.match(stderr.text, /plaintext HTTP/u)
  assert.match(stderr.text, /HTTPS reverse proxy|Tailscale Serve|tunnel/u)
})

function createGenerationSource(initial: { id: number } | undefined = { id: 1 }) {
  let snapshot: { id: number } | undefined = initial
  const listeners = new Set<() => void>()
  return {
    getSnapshot: () => snapshot,
    subscribe: (listener: () => void) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    set(next: { id: number } | undefined): void {
      snapshot = next
      for (const listener of [...listeners]) listener()
    },
  }
}

test('a >49-day lifetime wakes only to recompute the deadline and never renews early', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
  try {
    const start = new Date('2026-01-01T00:00:00Z').getTime()
    vi.setSystemTime(start)
    const day = 24 * 60 * 60 * 1000
    const lifetime = 60 * day
    const authority = new RemoteCookieAuthority({
      cookie: 'dsh-auth=long',
      expiresAtMs: start + lifetime,
      maxAgeMs: lifetime,
      updatedAtMs: start,
    })
    const home = join('/nonexistent-long-timer-root', 'home')
    const store = await createRemoteCredentialStore({ dshAnchor: ANCHOR, dshHome: home })
    const getLoginUrl = vi.fn(async () => ({ ok: true as const, value: { url: `${BASE}?token=x` } }))
    const controller = createRemoteRenewalController({
      baseUrl: BASE,
      store,
      cookieSource: authority,
      getLoginUrl,
      generation: createGenerationSource(),
      onAuthFailure: () => { assert.fail('unexpected auth failure') },
      state: { ownedRevision: undefined },
      now: () => Date.now(),
      fetch: async () => new Response(null, { status: 500 }),
    })
    // Half-life is 30 days; the first segment is capped at 2^31 - 1 ms.
    assert.ok(vi.getTimerCount() > 0)
    await vi.advanceTimersByTimeAsync(2_147_483_647)
    assert.equal(getLoginUrl.mock.calls.length, 0, 'the segment wake did not start renewal')
    const remaining = 30 * day - 2_147_483_647
    await vi.advanceTimersByTimeAsync(remaining - 1)
    assert.equal(getLoginUrl.mock.calls.length, 0, 'renewal never fires before the half-life')
    await vi.advanceTimersByTimeAsync(1)
    await waitFor(() => getLoginUrl.mock.calls.length === 1, 'half-life renewal start')
    await controller.dispose()
  } finally {
    vi.useRealTimers()
  }
})

test('renewal advances the in-memory cookie and conditionally updates the cache; next dispatch sees the new cookie', async t => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
  const life = testLifecycle({ after: t.onTestFinished })
  try {
    const start = new Date('2026-02-01T00:00:00Z').getTime()
    vi.setSystemTime(start)
    const home = life.tempDir('remote-auth-renew-')
    const store = await createRemoteCredentialStore({ dshAnchor: ANCHOR, dshHome: home })
    const saved = await store.commit({
      baseUrl: BASE,
      expected: { kind: 'absent' },
      fields: { cookie: 'dsh-auth=old', expiresAtMs: start + 10_000, maxAgeMs: 10_000, updatedAtMs: start },
    })
    assert.equal(saved.saved, true)
    const authority = new RemoteCookieAuthority({
      cookie: 'dsh-auth=old',
      expiresAtMs: start + 10_000,
      maxAgeMs: 10_000,
      updatedAtMs: start,
    })
    const state = { ownedRevision: saved.saved ? saved.entry.revision : undefined }
    const getLoginUrl = vi.fn(async (request: { baseUrl: string }) => {
      assert.equal(request.baseUrl, BASE)
      return { ok: true as const, value: { url: `${BASE}?token=renewal-launch-token` } }
    })
    const fetchCalls: Array<{ cookie: string | undefined; url: string }> = []
    const controller = createRemoteRenewalController({
      baseUrl: BASE,
      store,
      cookieSource: authority,
      getLoginUrl,
      generation: createGenerationSource(),
      onAuthFailure: () => { assert.fail('unexpected auth failure') },
      state,
      now: () => Date.now(),
      fetch: async (input, init) => {
        const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
        const headers = new Headers(init?.headers)
        fetchCalls.push({ cookie: headers.get('cookie') ?? undefined, url: url.href })
        return loginResponse('dsh-auth=new; Max-Age=20; Path=/')
      },
    })
    await vi.advanceTimersByTimeAsync(4_999)
    assert.equal(fetchCalls.length, 0, 'renewal waits until expiresAt - maxAge/2')
    await vi.advanceTimersByTimeAsync(1)
    await waitFor(() => authority.current().cookie === 'dsh-auth=new', 'renewed memory cookie')
    assert.equal(getLoginUrl.mock.calls.length, 1)
    assert.equal(fetchCalls.length, 1)
    assert.equal(fetchCalls[0]?.cookie, 'dsh-auth=old', 'renewal sends the current memory cookie')
    assert.match(fetchCalls[0]?.url ?? '', /\?token=renewal-launch-token$/u)
    const memory = authority.current()
    assert.equal(memory.revision, 2, 'the memory snapshot revision advances')
    assert.equal(authority.current().cookie, 'dsh-auth=new', 'the next dispatch reads the new memory cookie')
    await waitFor(() => state.ownedRevision !== (saved.saved ? saved.entry.revision : undefined), 'owned cache revision update')
    const stored = await store.read(BASE)
    assert.ok(stored !== undefined)
    assert.equal(stored.cookie, 'dsh-auth=new')
    assert.equal(stored.revision, state.ownedRevision)
    await controller.dispose()
  } finally {
    vi.useRealTimers()
  }
})

test('renewal never resurrects a cached entry deleted by logout and warns without secrets', async t => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
  const life = testLifecycle({ after: t.onTestFinished })
  try {
    const start = new Date('2026-03-01T00:00:00Z').getTime()
    vi.setSystemTime(start)
    const home = life.tempDir('remote-auth-no-resurrect-')
    const store = await createRemoteCredentialStore({ dshAnchor: ANCHOR, dshHome: home })
    const saved = await store.commit({
      baseUrl: BASE,
      expected: { kind: 'absent' },
      fields: { cookie: 'dsh-auth=old', expiresAtMs: start + 10_000, maxAgeMs: 10_000, updatedAtMs: start },
    })
    assert.equal(saved.saved, true)
    const initialRevision = saved.saved ? saved.entry.revision : ''
    const authority = new RemoteCookieAuthority({
      cookie: 'dsh-auth=old',
      expiresAtMs: start + 10_000,
      maxAgeMs: 10_000,
      updatedAtMs: start,
    })
    const warnings: string[] = []
    const state = { ownedRevision: initialRevision }
    const controller = createRemoteRenewalController({
      baseUrl: BASE,
      store,
      cookieSource: authority,
      getLoginUrl: async () => ({ ok: true as const, value: { url: `${BASE}?token=renew-me` } }),
      generation: createGenerationSource(),
      onAuthFailure: () => { assert.fail('unexpected auth failure') },
      state,
      now: () => Date.now(),
      diag: {
        debug: () => {}, info: () => {}, warn: (_message, fields) => { warnings.push(JSON.stringify(fields)) }, error: () => {}, dispose: () => {},
      },
      fetch: async () => loginResponse('dsh-auth=renewed; Max-Age=20; Path=/'),
    })
    assert.equal(await store.delete(BASE), 'removed')
    await vi.advanceTimersByTimeAsync(5_000)
    await waitFor(() => authority.current().cookie === 'dsh-auth=renewed', 'memory renewal despite deleted cache')
    await waitFor(() => warnings.length > 0, 'cache-not-saved warning')
    assert.equal(await store.read(BASE), undefined, 'the deleted entry is not resurrected')
    assert.equal(state.ownedRevision, initialRevision, 'the failed conditional write does not adopt a new revision')
    assert.equal(warnings.join(' ').includes('dsh-auth=renewed') || warnings.join(' ').includes('renew-me'), false)
    await controller.dispose()
  } finally {
    vi.useRealTimers()
  }
})

test('a stale renewal response never advances memory or triggers fatal auth', async () => {
  const start = 1_800_000_000_000
  const now = start + 600
  let resolveFetch: ((response: Response) => void) | undefined
  let fetchCalled = false
  let fetchCalls = 0
  const fetchPromise = new Promise<Response>(resolve => { resolveFetch = resolve })
  const authority = new RemoteCookieAuthority({
    cookie: 'dsh-auth=old',
    expiresAtMs: start + 1000,
    maxAgeMs: 1000,
    updatedAtMs: start,
  })
  const generation = createGenerationSource()
  const onAuthFailure = vi.fn()
  const home = join('/nonexistent-stale-root', 'home')
  const store = await createRemoteCredentialStore({ dshAnchor: ANCHOR, dshHome: home })
  const controller = createRemoteRenewalController({
    baseUrl: BASE,
    store,
    cookieSource: authority,
    getLoginUrl: async () => ({ ok: true as const, value: { url: `${BASE}?token=tok` } }),
    generation,
    onAuthFailure,
    state: { ownedRevision: undefined },
    now: () => now,
    fetch: async (_input, init) => {
      fetchCalls += 1
      if (fetchCalls === 1) {
        fetchCalled = true
        return await fetchPromise
      }
      // The new generation starts its own in-flight renewal; hold it until
      // dispose aborts it so only the stale 401 is observed here.
      return await new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal
        if (signal?.aborted === true) { reject(new Error('aborted')); return }
        signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
      })
    },
  })
  // The renewal is inside the half-life window; wait for the request to be in flight.
  await waitFor(() => fetchCalled, 'renewal fetch dispatch')
  generation.set({ id: 2 })
  resolveFetch!(new Response(null, { status: 401 }))
  for (let index = 0; index < 40; index += 1) await new Promise<void>(resolve => setImmediate(resolve))
  assert.equal(onAuthFailure.mock.calls.length, 0, 'stale 401 does not kill the new generation')
  assert.equal(authority.current().cookie, 'dsh-auth=old')
  assert.equal(authority.current().revision, 1)
  assert.ok(fetchCalls >= 1)
  await controller.dispose()
})

test('a current renewal 401 enters the unified auth failure and cache diagnostics stay sanitized', async () => {
  const start = 1_800_000_000_000
  const now = start + 600
  const authority = new RemoteCookieAuthority({
    cookie: 'dsh-auth=old',
    expiresAtMs: start + 1000,
    maxAgeMs: 1000,
    updatedAtMs: start,
  })
  const failures: RemoteAuthFailureError[] = []
  const home = join('/nonexistent-current-401-root', 'home')
  const store = await createRemoteCredentialStore({ dshAnchor: ANCHOR, dshHome: home })
  const controller = createRemoteRenewalController({
    baseUrl: BASE,
    store,
    cookieSource: authority,
    getLoginUrl: async () => ({ ok: true as const, value: { url: `${BASE}?token=tok` } }),
    generation: createGenerationSource(),
    onAuthFailure: error => { failures.push(error) },
    state: { ownedRevision: undefined },
    now: () => now,
    fetch: async () => new Response(null, { status: 401 }),
  })
  await waitFor(() => failures.length === 1, 'current 401 failure')
  assert.equal(failures[0]?.status, 401)
  assert.equal(failures[0]?.kind, 'expired')
  assert.match(failures[0]?.message ?? '', /--relogin/u)
  assert.equal(authority.current().cookie, 'dsh-auth=old')
  assert.equal(authority.current().revision, 1)
  await controller.dispose()
})

test('auth warnings and errors redact URLs, cookies and token parameters', () => {
  const text = sanitizeRemoteAuthText('failed Cookie: dsh-auth=secret https://host/path/?token=abc Cookie: x=1')
  assert.equal(text.includes('secret') || text.includes('abc') || text.includes('https://'), false)
  const warning = new RemoteCredentialStoreError('REMOTE_CREDENTIALS_UNSAFE', 'remote credential store: unsafe cache')
  assert.doesNotMatch(warning.message, /cookie|token/iu)
  assert.throws(() => parseRemoteCredentialInput('http://evil/?token=abc', BASE), RemoteCredentialInputError)
})

test('TUI identity probes request explicit schema 2 and accept strict schema 2', async t => {
  const life = testLifecycle({ after: t.onTestFinished })
  const home = life.tempDir('remote-auth-schema2-')
  const store = await createRemoteCredentialStore({ dshAnchor: ANCHOR, dshHome: home })
  const saved = await store.commit({ baseUrl: BASE, expected: { kind: 'absent' }, fields: seedFields('dsh-auth=old') })
  assert.equal(saved.saved, true)
  const urls: URL[] = []
  const session = await authenticateRemoteClient({
    dshAnchor: ANCHOR,
    dshVersion: DSH_VERSION,
    baseUrl: BASE,
    policy: 'tui',
    store,
    dshHome: home,
    fetch: async (input) => {
      urls.push(new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url))
      return jsonResponse(IDENTITY_V2)
    },
  })
  assert.equal(session.identity.schema, 2)
  assert.deepEqual(session.identity, IDENTITY_V2)
  assert.equal(urls.length, 1)
  assert.equal(urls[0]?.pathname, '/api/pi-tui.remote-host')
  assert.deepEqual(urls[0]?.searchParams.getAll('schema'), ['2'])
})

test('Native cache-only attach refuses missing and expired cache before any network or prompt', async t => {
  const life = testLifecycle({ after: t.onTestFinished })
  const home = life.tempDir('remote-native-attach-cache-')
  const store = await createRemoteCredentialStore({ dshAnchor: ANCHOR, dshHome: home })
  const tty = new FakeTty()
  const stderr = new CaptureSink()
  let fetches = 0
  await assert.rejects(
    authenticateRemoteClient({
      dshAnchor: ANCHOR,
      dshVersion: DSH_VERSION,
      baseUrl: BASE,
      policy: 'native-attach',
      store,
      dshHome: home,
      stdin: tty,
      stderr,
      fetch: async () => { fetches += 1; throw new Error('network must not be reached') },
    }),
    (error: unknown) => error instanceof Error && (error as { code?: string }).code === 'REMOTE_CREDENTIAL_MISSING',
  )
  const expired = await store.commit({
    baseUrl: BASE,
    expected: { kind: 'absent' },
    fields: { cookie: 'dsh-auth=old', expiresAtMs: Date.now() - 1, maxAgeMs: 10_000, updatedAtMs: Date.now() - 10_001 },
  })
  assert.equal(expired.saved, true)
  await assert.rejects(
    authenticateRemoteClient({
      dshAnchor: ANCHOR,
      dshVersion: DSH_VERSION,
      baseUrl: BASE,
      policy: 'native-attach',
      store,
      dshHome: home,
      stdin: tty,
      stderr,
      fetch: async () => { fetches += 1; throw new Error('network must not be reached') },
    }),
    (error: unknown) => error instanceof Error && (error as { code?: string }).code === 'REMOTE_CREDENTIAL_EXPIRED',
  )
  assert.equal(fetches, 0)
  assert.deepEqual(tty.rawCalls, [])
  assert.equal(stderr.text, '')
})

test('Native cache-only attach requires schema 2 and preserves the stable error classification', async t => {
  const life = testLifecycle({ after: t.onTestFinished })
  const home = life.tempDir('remote-native-attach-errors-')
  const store = await createRemoteCredentialStore({ dshAnchor: ANCHOR, dshHome: home })
  const seeded = await store.commit({ baseUrl: BASE, expected: { kind: 'absent' }, fields: seedFields('dsh-auth=cached') })
  assert.equal(seeded.saved, true)
  const cached = async () => await store.read(BASE)
  const run = (fetch: typeof globalThis.fetch) => authenticateRemoteClient({
    dshAnchor: ANCHOR,
    dshVersion: DSH_VERSION,
    baseUrl: BASE,
    policy: 'native-attach',
    store,
    dshHome: home,
    fetch,
    stderr: new CaptureSink(),
  })
  const ok = await run(async (input) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
    assert.deepEqual(url.searchParams.getAll('schema'), ['2'])
    return jsonResponse(IDENTITY_V2)
  })
  assert.deepEqual(ok.identity, IDENTITY_V2)
  assert.equal(ok.cookieSource.current().cookie, 'dsh-auth=cached')
  assert.equal((await cached())?.revision, seeded.saved ? seeded.entry.revision : '')
  await assert.rejects(run(async () => new Response(null, { status: 401 })), (error: unknown) =>
    error instanceof RemoteAuthFailureError && error.code === 'HOST_AUTH_FAILED' && error.status === 401 && error.kind === 'expired')
  await assert.rejects(run(async () => new Response(null, { status: 403 })), (error: unknown) =>
    error instanceof RemoteAuthFailureError && error.code === 'HOST_AUTH_FAILED' && error.status === 403 && error.kind === 'access-denied')
  await assert.rejects(run(async () => jsonResponse(IDENTITY)), (error: unknown) =>
    error instanceof Error && (error as { code?: string }).code === 'REMOTE_NATIVE_UNSUPPORTED')
  await assert.rejects(run(async () => jsonResponse({ ...IDENTITY, dshVersion: '0.3.0-rc.4' })), (error: unknown) =>
    error instanceof Error && (error as { code?: string }).code === 'HOST_PROTOCOL_INCOMPATIBLE')
  await assert.rejects(run(async () => new Response('not json', { status: 200 })), (error: unknown) =>
    error instanceof Error && (error as { code?: string }).code === 'HOST_PROTOCOL_INCOMPATIBLE')
  await assert.rejects(run(async () => { throw new Error('network down') }), (error: unknown) =>
    error instanceof Error && (error as { code?: string }).code === 'HOST_UNRESPONSIVE')
})

test('Native explicit login reports already-authenticated, persists after a real commit and never overwrites a conflict', async t => {
  const life = testLifecycle({ after: t.onTestFinished })
  {
    const home = life.tempDir('remote-native-login-cached-')
    const store = await createRemoteCredentialStore({ dshAnchor: ANCHOR, dshHome: home })
    const seeded = await store.commit({ baseUrl: BASE, expected: { kind: 'absent' }, fields: seedFields('dsh-auth=cached') })
    assert.equal(seeded.saved, true)
    const tty = new FakeTty()
    let fetches = 0
    const session = await authenticateRemoteClient({
      dshAnchor: ANCHOR,
      dshVersion: DSH_VERSION,
      baseUrl: BASE,
      policy: 'native-login',
      store,
      dshHome: home,
      stdin: tty,
      stderr: new CaptureSink(),
      fetch: async () => { fetches += 1; return jsonResponse(IDENTITY_V2) },
    })
    assert.equal(session.loginOutcome, 'already-authenticated')
    assert.equal(fetches, 1)
    assert.deepEqual(tty.rawCalls, [])
    assert.equal((await store.read(BASE))?.revision, seeded.saved ? seeded.entry.revision : '')
  }
  {
    const home = life.tempDir('remote-native-login-persist-')
    const store = await createRemoteCredentialStore({ dshAnchor: ANCHOR, dshHome: home })
    const tty = new FakeTty()
    const calls: string[] = []
    const promise = authenticateRemoteClient({
      dshAnchor: ANCHOR,
      dshVersion: DSH_VERSION,
      baseUrl: BASE,
      policy: 'native-login',
      store,
      dshHome: home,
      stdin: tty,
      stderr: new CaptureSink(),
      fetch: async (input, init) => {
        const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
        if (url.searchParams.get('token') === 'native-token') {
          calls.push('exchange')
          return loginResponse('dsh-auth=native; Max-Age=2592000; Path=/; HttpOnly')
        }
        calls.push('probe')
        assert.deepEqual(url.searchParams.getAll('schema'), ['2'])
        assert.equal(new Headers(init?.headers).get('cookie'), 'dsh-auth=native')
        return jsonResponse(IDENTITY_V2)
      },
    })
    await waitFor(() => tty.listenerCount('data') > 0, 'native login prompt')
    tty.emit('data', 'native-token\r')
    const session = await promise
    assert.equal(session.loginOutcome, 'persisted')
    assert.deepEqual(calls, ['exchange', 'probe'])
    const stored = await store.read(BASE)
    assert.ok(stored !== undefined)
    assert.equal(stored.cookie, 'dsh-auth=native')
    assert.equal(session.ownedCacheRevision, stored.revision)
  }
  {
    const home = life.tempDir('remote-native-login-conflict-')
    const store = await createRemoteCredentialStore({ dshAnchor: ANCHOR, dshHome: home })
    const seeded = await store.commit({ baseUrl: BASE, expected: { kind: 'absent' }, fields: seedFields('dsh-auth=old') })
    assert.equal(seeded.saved, true)
    const initialRevision = seeded.saved ? seeded.entry.revision : ''
    const tty = new FakeTty()
    const promise = authenticateRemoteClient({
      dshAnchor: ANCHOR,
      dshVersion: DSH_VERSION,
      baseUrl: BASE,
      policy: 'native-login',
      relogin: true,
      store,
      dshHome: home,
      stdin: tty,
      stderr: new CaptureSink(),
      fetch: async (input) => {
        const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
        if (url.searchParams.get('token') === 'relogin-token') {
          return loginResponse('dsh-auth=relogin; Max-Age=2592000; Path=/; HttpOnly')
        }
        const competing = await store.commit({
          baseUrl: BASE,
          expected: { kind: 'revision', revision: initialRevision },
          fields: seedFields('dsh-auth=competitor'),
        })
        assert.equal(competing.saved, true)
        return jsonResponse(IDENTITY_V2)
      },
    })
    await waitFor(() => tty.listenerCount('data') > 0, 'native relogin prompt')
    tty.emit('data', 'relogin-token\r')
    await assert.rejects(promise, (error: unknown) =>
      error instanceof Error && (error as { code?: string }).code === 'REMOTE_LOGIN_NOT_PERSISTED')
    const stored = await store.read(BASE)
    assert.equal(stored?.cookie, 'dsh-auth=competitor', 'a conflicting committed entry is never overwritten')
  }
})

test('Native explicit login cancellation, explicit commit signal and a known commit receipt stay honest', async t => {
  const life = testLifecycle({ after: t.onTestFinished })
  {
    const home = life.tempDir('remote-native-login-cancel-')
    const store = await createRemoteCredentialStore({ dshAnchor: ANCHOR, dshHome: home })
    const tty = new FakeTty()
    const promise = authenticateRemoteClient({
      dshAnchor: ANCHOR,
      dshVersion: DSH_VERSION,
      baseUrl: BASE,
      policy: 'native-login',
      store,
      dshHome: home,
      stdin: tty,
      stderr: new CaptureSink(),
      fetch: async () => { throw new Error('unused') },
    })
    await waitFor(() => tty.listenerCount('data') > 0, 'native cancellation prompt')
    tty.emit('data', '\u0003')
    await assert.rejects(promise, (error: unknown) =>
      error instanceof Error && (error as { code?: string }).code === 'REMOTE_LOGIN_CANCELLED')
  }
  {
    const controller = new AbortController()
    const committed = seedFields('dsh-auth=commit')
    const entry = { ...committed, revision: 'rev-known' }
    let commitSignal: AbortSignal | undefined
    const fakeStore = {
      read: async () => undefined,
      commit: async (request: { readonly signal?: AbortSignal }) => {
        commitSignal = request.signal
        controller.abort(new Error('late cancel'))
        return { saved: true as const, entry }
      },
      delete: async () => 'absent' as const,
    }
    const tty = new FakeTty()
    const promise = authenticateRemoteClient({
      dshAnchor: ANCHOR,
      dshVersion: DSH_VERSION,
      baseUrl: BASE,
      policy: 'native-login',
      store: fakeStore as never,
      dshHome: join('/nonexistent-native-commit-root', 'home'),
      stdin: tty,
      stderr: new CaptureSink(),
      signal: controller.signal,
      fetch: async (input) => {
        const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
        if (url.searchParams.get('token') === 'commit-token') {
          return loginResponse('dsh-auth=commit; Max-Age=2592000; Path=/; HttpOnly')
        }
        return jsonResponse(IDENTITY_V2)
      },
    })
    await waitFor(() => tty.listenerCount('data') > 0, 'native commit prompt')
    tty.emit('data', 'commit-token\r')
    const session = await promise
    assert.equal(session.loginOutcome, 'persisted')
    assert.equal(commitSignal, controller.signal, 'the explicit login signal reaches store.commit')
  }
})
