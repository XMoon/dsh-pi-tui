/**
 * M6 headless Web CLI: the REAL installed `dsh --profile pi-tui web ...`
 * commands against one isolated packed Host.
 *
 * The case drives the public CLI entry (never an internal process harness):
 * first the Host-absent refusal, then a real `daemon start`, the five Web verbs,
 * the official token -> Cookie -> Web shell exchange, real unauthenticated and
 * cross-site refusals on the Owner-only route, and the disable path that leaves
 * `/connect` authenticated. The URL token is held only in local variables; no
 * trace or assertion dump contains it.
 *
 * @module split-process/web-cli-m6
 */

import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { join } from 'node:path'

import { SplitSmokeAssertionError } from '../../lib/split-smoke-diagnostics.mjs'
import { withInvalidSignature } from '../../lib/split-smoke-cookie.mjs'
import { findIsolatedProcesses, waitGone } from '../../lib/split-smoke-processes.mjs'
import { readKernelProcess } from '../../../src/runtime/native-process/identity.ts'

function assert(condition, message) {
  if (!condition) throw new SplitSmokeAssertionError(message)
}

function runCli(installation, args, extraEnv = {}) {
  const [executable, ...prefix] = installation.dshInvocation
  return spawnSync(executable, [...prefix, '--profile', 'pi-tui', ...args], {
    cwd: installation.profileDir,
    env: { ...installation.env, ...extraEnv },
    encoding: 'utf8',
    timeout: 180_000,
    shell: false,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
}

function statusFields(result) {
  const lines = (result.stdout ?? '').split('\n')
  const start = lines.findLastIndex(line => line.startsWith('profile='))
  const fields = {}
  if (start >= 0) {
    for (const line of lines.slice(start)) {
      const at = line.indexOf('=')
      if (at > 0 && !line.includes(' ')) fields[line.slice(0, at)] = line.slice(at + 1)
    }
  }
  return fields
}

function assertExit(result, code, label) {
  assert(result.status === code,
    `${label}: exit ${String(result.status)} != ${String(code)}; stderr tail: ${String(result.stderr ?? '').replace(/[\u0000-\u001f\u007f]/gu, ' ').slice(-800)}`)
}

function assertExactLine(result, line, label) {
  assertExit(result, 0, label)
  assert(result.stdout === `${line}\n`, `${label}: stdout was ${JSON.stringify(result.stdout)}, expected exactly ${JSON.stringify(`${line}\n`)}`)
  assert(result.stderr === '', `${label}: expected empty stderr, got ${JSON.stringify(result.stderr)}`)
}

function recordPaths(dshHome) {
  const root = join(dshHome, 'run', 'dsh-pi-tui')
  if (!existsSync(root)) return []
  const paths = []
  for (const scope of readdirSync(root, { withFileTypes: true })) {
    if (!scope.isDirectory()) continue
    const dir = join(root, scope.name)
    if (existsSync(join(dir, 'instance.json'))) {
      paths.push({
        instancePath: join(dir, 'instance.json'),
        launchPath: join(dir, 'launch.json'),
      })
    }
  }
  return paths
}

function readRecord(dshHome) {
  const paths = recordPaths(dshHome)
  assert(paths.length === 1, `expected exactly one published Host instance record, found ${paths.length}`)
  return JSON.parse(readFileSync(paths[0].instancePath, 'utf8'))
}

function readLaunch(dshHome, instanceId) {
  const paths = recordPaths(dshHome)
  const path = paths.find(candidate => JSON.parse(readFileSync(candidate.instancePath, 'utf8')).instanceId === instanceId)
  assert(path !== undefined, 'the authenticated Host launch material is missing')
  return JSON.parse(readFileSync(path.launchPath, 'utf8'))
}

/** Hard bound on one smoke-driver HTTP request, including a partial response. */
const WEB_CLI_HTTP_TIMEOUT_MS = 30_000

/**
 * One fresh-connection HTTP request for the smoke driver. Node fetch's pooled
 * keep-alive socket can already be closed after an earlier authenticated or
 * rejected response, so the token exchange and Web-shell reads deliberately use
 * a non-pooled request. The URL and its token never enter an error message.
 *
 * A response can begin and then lose its socket before `end`; the response
 * `error`/`aborted`/incomplete-`close` paths and the overall timeout all reject,
 * so a partial 200 can never leave the smoke awaiting forever.
 *
 * @param rawUrl - the absolute http(s) URL to request.
 * @param init - method/headers/body for the one request.
 * @param label - the case name used in the bounded failure message.
 */
export function requestFresh(rawUrl, init = {}, label = 'Web CLI') {
  return new Promise((resolve, reject) => {
    let url
    try {
      url = new URL(rawUrl)
    } catch {
      reject(new SplitSmokeAssertionError('the Web CLI smoke driver received an invalid URL'))
      return
    }
    let settled = false
    let timer
    const fail = code => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(new SplitSmokeAssertionError(`HTTP request failed during the ${label} case${code === undefined ? '' : ` (${code})`}`))
    }
    const succeed = value => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(value)
    }
    const request = url.protocol === 'https:' ? httpsRequest : httpRequest
    let req
    timer = setTimeout(() => {
      fail('ETIMEDOUT')
      req?.destroy()
    }, WEB_CLI_HTTP_TIMEOUT_MS)
    req = request(url, {
      method: init.method ?? 'GET',
      headers: init.headers ?? {},
      agent: false,
    }, response => {
      const chunks = []
      response.on('data', chunk => { chunks.push(chunk) })
      response.on('end', () => {
        succeed({
          status: response.statusCode ?? 0,
          headers: {
            get: name => {
              const value = response.headers[name.toLowerCase()]
              return Array.isArray(value) ? value.join(', ') : value ?? null
            },
            getSetCookie: () => Array.isArray(response.headers['set-cookie']) ? response.headers['set-cookie'] : [],
          },
          text: async () => Buffer.concat(chunks).toString('utf8'),
        })
      })
      response.on('error', () => { fail() })
      response.on('aborted', () => { fail('ECONNRESET') })
      response.on('close', () => {
        if (!response.complete) fail('ECONNRESET')
      })
    })
    req.on('error', error => {
      const code = error !== null && typeof error === 'object' && typeof error.code === 'string' ? error.code : undefined
      fail(code)
    })
    if (init.body !== undefined) req.write(init.body)
    req.end()
  })
}

function setCookiePair(response) {
  const headers = response.headers
  const raw = headers.getSetCookie?.() ?? (headers.get('set-cookie') === null ? [] : [headers.get('set-cookie')])
  return raw[0]?.split(';', 1)[0] ?? ''
}

function assertWebUrl(raw, record) {
  let url
  try { url = new URL(raw) } catch { throw new SplitSmokeAssertionError('web url: stdout is not a URL') }
  assert(url.protocol === 'http:', `web url: protocol is ${url.protocol}`)
  assert(url.origin === record.origin, `web url: origin ${url.origin} != authenticated Host origin ${record.origin}`)
  assert(url.pathname === '/', `web url: pathname is ${url.pathname}`)
  assert(url.username === '' && url.password === '' && url.hash === '', 'web url: URL carries userinfo or a fragment')
  assert([...url.searchParams.keys()].length === 1 && url.searchParams.getAll('token').length === 1,
    'web url: query must contain exactly one token')
  assert(url.searchParams.get('token') !== '', 'web url: token is empty')
  return url
}

/**
 * Create a fake local opener that validates its URL argument against a
 * SHA-256 digest and writes ONLY a non-secret MATCH/MISMATCH marker. The URL
 * (and therefore its token) is never persisted to a fixture file.
 */
function fakeOpener(installation, name, expectedSha256) {
  const bin = join(installation.workDir, `web-cli-fake-bin-${String(process.pid)}`)
  const log = join(installation.workDir, `web-cli-opener-${String(process.pid)}.log`)
  mkdirSync(bin, { recursive: true, mode: 0o700 })
  const script = join(bin, name)
  writeFileSync(script, [
    '#!/bin/sh',
    'umask 077',
    'if command -v sha256sum >/dev/null 2>&1; then',
    '  digest=$(printf \'%s\' "$1" | sha256sum | awk \'{print $1}\')',
    'else',
    '  digest=$(printf \'%s\' "$1" | shasum -a 256 | awk \'{print $1}\')',
    'fi',
    'if [ "$digest" = "$M6_WEB_OPEN_EXPECT_SHA256" ]; then',
    '  printf \'MATCH\\n\' > "$M6_WEB_OPEN_LOG"',
    '  exit 0',
    'fi',
    'printf \'MISMATCH\\n\' > "$M6_WEB_OPEN_LOG"',
    'exit 1',
    '',
  ].join('\n'), { mode: 0o755 })
  chmodSync(script, 0o755)
  return {
    bin,
    log,
    env: {
      PATH: `${bin}:${installation.env.PATH ?? ''}`,
      M6_WEB_OPEN_LOG: log,
      M6_WEB_OPEN_EXPECT_SHA256: expectedSha256,
    },
  }
}

/**
 * Drive the real public Web CLI against one isolated installed profile.
 * @param context - the selected split-process case context.
 * @returns the case verdict facts.
 */
export async function runWebCliM6({ installation, dshHome, trace, EntryProcess, entries, base, recordProcessIdentity }) {
  const result = {
    status: 'PASS',
    headlessCli: 'PASS',
    hostPidUnchanged: true,
    tokenExchanged: true,
    anonymousPostRefused: true,
    crossSitePostRefused: true,
  }
  let hostStarted = false
  let token
  const outputs = []
  try {
    // ── A. Host absent: web status is a clean refusal and never starts a Host ──
    const before = statusFields(runCli(installation, ['daemon', 'status']))
    assert(before.host === 'stopped', `web-cli: the isolated Profile began with host=${String(before.host)}`)
    const absent = runCli(installation, ['web', 'status'])
    outputs.push(`${absent.stdout}${absent.stderr}`)
    assertExit(absent, 3, 'web status with no Host')
    assert(absent.stdout === '', 'web status with no Host must print nothing on stdout')
    assert(/^dsh-pi-tui web: HOST_NOT_RUNNING: /u.test(absent.stderr ?? ''),
      `web status with no Host did not report HOST_NOT_RUNNING: ${String(absent.stderr)}`)
    assert((absent.stderr ?? '').includes('daemon start'), 'web status with no Host must suggest daemon start')
    const stillStopped = statusFields(runCli(installation, ['daemon', 'status']))
    assert(stillStopped.host === 'stopped', 'web status started a Host')
    assert(recordPaths(dshHome).length === 0, 'web status published an instance record without a Host')
    trace('m6-web-cli-absent', { host: 'stopped', exit: absent.status })

    // ── B. Real Host start; default-off status ────────────────────────────
    const started = runCli(installation, ['daemon', 'start'])
    assertExit(started, 0, 'daemon start')
    hostStarted = true
    const startFields = statusFields(started)
    assert(startFields.host === 'ready', `daemon start did not reach host=ready: ${JSON.stringify(startFields)}`)
    const record = readRecord(dshHome)
    const hostPid = record.hostPid
    const instanceId = record.instanceId
    assert(typeof hostPid === 'number' && hostPid > 0, 'the published Host record has no PID')
    recordProcessIdentity?.({
      role: 'host',
      pid: hostPid,
      instanceId,
      scopeId: record.scopeId,
      kernelUniqueId: record.schema === 2 ? record.hostKernelIdentity.uniqueId : record.hostStarttime,
    })
    const disabledStatus = runCli(installation, ['web', 'status'])
    outputs.push(`${disabledStatus.stdout}${disabledStatus.stderr}`)
    assertExactLine(disabledStatus, 'web=disabled', 'web status default-off')

    // `web disable` is idempotent on the already-disabled roster.
    assertExactLine(runCli(installation, ['web', 'disable']), 'web=disabled', 'web disable default-off')
    assertExactLine(runCli(installation, ['web', 'status']), 'web=disabled', 'web status after idempotent disable')

    // ── C. URL/open refuse, then enable ──────────────────────────────────
    const disabledUrl = runCli(installation, ['web', 'url'])
    outputs.push(`${disabledUrl.stdout}${disabledUrl.stderr}`)
    assertExit(disabledUrl, 4, 'web url while disabled')
    assert(disabledUrl.stdout === '', 'web url while disabled must print nothing on stdout')
    assert(/^dsh-pi-tui web: WEB_DISABLED: /u.test(disabledUrl.stderr ?? ''), 'web url while disabled did not report WEB_DISABLED')
    const disabledOpen = runCli(installation, ['web', 'open'])
    outputs.push(`${disabledOpen.stdout}${disabledOpen.stderr}`)
    assertExit(disabledOpen, 4, 'web open while disabled')
    assert(disabledOpen.stdout === '', 'web open while disabled must print nothing on stdout')
    assert(/^dsh-pi-tui web: WEB_DISABLED: /u.test(disabledOpen.stderr ?? ''), 'web open while disabled did not report WEB_DISABLED')

    // Unauthenticated GET and a legal POST body must both be refused by the
    // official Connection admission BEFORE the route handler; the legal POST
    // would enable Web if the fence were broken, so the following status is a
    // real business-spy negative.
    const anonymousGet = await requestFresh(`${record.origin}/api/pi-tui.web-control`)
    assert([401, 403].includes(anonymousGet.status), `anonymous GET was not refused: HTTP ${anonymousGet.status}`)
    await anonymousGet.body?.cancel()
    const anonymousPost = await requestFresh(`${record.origin}/api/pi-tui.web-control`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ schema: 1, instanceId, op: 'enable' }),
    })
    assert([401, 403].includes(anonymousPost.status), `anonymous POST was not refused: HTTP ${anonymousPost.status}`)
    await anonymousPost.body?.cancel()
    assertExactLine(runCli(installation, ['web', 'status']), 'web=disabled', 'web status after anonymous POST')

    assertExactLine(runCli(installation, ['web', 'enable']), 'web=enabled', 'web enable')
    assertExactLine(runCli(installation, ['web', 'status']), 'web=enabled', 'web status enabled')
    const afterEnable = statusFields(runCli(installation, ['daemon', 'status']))
    assert(afterEnable.host === 'ready' && afterEnable.pid === String(hostPid) && afterEnable.instance === instanceId.slice(0, 8),
      `Web enable changed the Host identity: ${JSON.stringify(afterEnable)}`)
    trace('m6-web-cli-enabled', { hostPid, instance: instanceId.slice(0, 8), state: 'enabled' })

    // ── D. web url + official token exchange -> real Web shell ───────────
    const urlResult = runCli(installation, ['web', 'url'])
    outputs.push(`${urlResult.stdout}${urlResult.stderr}`)
    assertExit(urlResult, 0, 'web url')
    assert(urlResult.stderr === '', 'web url success must have empty stderr')
    const urlLine = urlResult.stdout ?? ''
    assert(urlLine.endsWith('\n') && !urlLine.slice(0, -1).includes('\n'), 'web url stdout must be exactly one line')
    token = new URL(urlLine.trim()).searchParams.get('token')
    assert(typeof token === 'string' && token !== '', 'web url carried no token')
    assertWebUrl(urlLine.trim(), record)
    let exchange
    try {
      exchange = await requestFresh(urlLine.trim())
    } catch (error) {
      const status = statusFields(runCli(installation, ['daemon', 'status']))
      throw new SplitSmokeAssertionError(`${error instanceof Error ? error.message : 'Web token exchange failed'}; host=${status.host ?? 'unknown'} pid=${status.pid ?? 'none'}`)
    }
    assert(exchange.status === 303, `the official Web token exchange returned HTTP ${exchange.status}`)
    assert(/\bno-store\b/iu.test(exchange.headers.get('cache-control') ?? ''), 'the Web token exchange is not no-store')
    const browserCookie = setCookiePair(exchange)
    assert(browserCookie !== '', 'the official Web token exchange minted no Cookie')
    const forgedBrowserCookie = withInvalidSignature(browserCookie)
    const ownerStatusProbe = await requestFresh(`${record.origin}/api/pi-tui.web-control`, { headers: { cookie: browserCookie } })
    assert(ownerStatusProbe.status === 200, `owner Web status probe returned HTTP ${ownerStatusProbe.status}`)
    const ownerStatus = JSON.parse(await ownerStatusProbe.text())
    assert(ownerStatus.schema === 1 && ownerStatus.instanceId === instanceId
      && ownerStatus.state === 'enabled', 'owner Web status probe did not prove the enabled state')
    const index = await requestFresh(`${record.origin}/`, { headers: { cookie: browserCookie } })
    const indexBody = await index.text()
    assert(index.status === 200, `the authenticated Web shell returned HTTP ${index.status}`)
    assert(indexBody.includes('__ModuleLoader__'), 'the authenticated Web shell carries no official module bootstrap')
    trace('m6-web-cli-url', { exchange: exchange.status, index: index.status, tokenPresent: true, tokenPersisted: false })

    // DS-05: with Web really enabled, a legal `url` operation must still be
    // refused without Owner admission. HTTP status alone is not enough: no
    // response may carry the URL or its token.
    const urlBody = JSON.stringify({ schema: 1, instanceId, op: 'url' })
    for (const [label, headers] of [
      ['anonymous', { 'content-type': 'application/json' }],
      ['forged', { 'content-type': 'application/json', cookie: forgedBrowserCookie }],
    ]) {
      const urlProbe = await requestFresh(`${record.origin}/api/pi-tui.web-control`, {
        method: 'POST',
        headers,
        body: urlBody,
      })
      assert([401, 403].includes(urlProbe.status), `DS-05 ${label} url POST was not refused: HTTP ${urlProbe.status}`)
      const body = await urlProbe.text()
      assert(!body.includes(token) && !/\btoken=/iu.test(body), `DS-05 ${label} url POST leaked credential material`)
      assert(!/^https?:\/\//iu.test(body.trim()), `DS-05 ${label} url POST leaked an authenticated URL`)
      assert(!/"(?:url|instanceId)"/iu.test(body), `DS-05 ${label} url POST projected a success payload`)
      assertExactLine(runCli(installation, ['web', 'status']), 'web=enabled',
        `DS-05 Web status after ${label} url POST`)
    }
    for (const [label, headers] of [
      ['anonymous', {}],
      ['forged', { cookie: forgedBrowserCookie }],
    ]) {
      const enabledStatusProbe = await requestFresh(`${record.origin}/api/pi-tui.web-control`, { headers })
      assert([401, 403].includes(enabledStatusProbe.status),
        `DS-05 ${label} GET while Web enabled returned HTTP ${enabledStatusProbe.status}`)
      const enabledStatusText = await enabledStatusProbe.text()
      assert(!/\benabled\b|\btoken=/iu.test(enabledStatusText), `DS-05 ${label} GET projected enabled Web state`)
    }

    // A cross-site request carrying a real browser Cookie must still be refused
    // by the official Origin/Sec-Fetch fence and must not toggle Web.
    const crossSite = await requestFresh(`${record.origin}/api/pi-tui.web-control`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: browserCookie,
        origin: 'http://evil.example',
        'sec-fetch-site': 'cross-site',
      },
      body: JSON.stringify({ schema: 1, instanceId, op: 'disable' }),
    })
    assert([403, 401].includes(crossSite.status), `cross-site POST was not refused: HTTP ${crossSite.status}`)
    await crossSite.body?.cancel()
    assertExactLine(runCli(installation, ['web', 'status']), 'web=enabled', 'web status after cross-site POST')

    // ── E. web open uses the local opener only ───────────────────────────
    // The fake opener compares the URL argument to a digest and records only
    // MATCH/MISMATCH, so the authenticated token never reaches a fixture file.
    const openerName = process.platform === 'darwin' ? 'open' : 'xdg-open'
    const expectedUrlSha256 = createHash('sha256').update(urlLine.trim()).digest('hex')
    const opener = fakeOpener(installation, openerName, expectedUrlSha256)
    const openResult = runCli(installation, ['web', 'open'], opener.env)
    outputs.push(`${openResult.stdout}${openResult.stderr}`)
    assertExactLine(openResult, 'browser=requested', 'web open')
    assert(existsSync(opener.log), 'web open never invoked the local OS opener')
    const openerMarker = readFileSync(opener.log, 'utf8')
    assert(openerMarker === 'MATCH\n', `the local opener received a different URL (marker ${JSON.stringify(openerMarker)})`)
    assert(!openerMarker.includes(token) && !openerMarker.includes('token='), 'the opener fixture persisted the URL token')
    assertExactLine(runCli(installation, ['web', 'status']), 'web=enabled', 'web status after open')

    // ── F. Disable: SPA withdrawn, Host and /connect unchanged ───────────
    assertExactLine(runCli(installation, ['web', 'disable']), 'web=disabled', 'web disable')
    const afterDisable = statusFields(runCli(installation, ['daemon', 'status']))
    assert(afterDisable.host === 'ready' && afterDisable.pid === String(hostPid) && afterDisable.instance === instanceId.slice(0, 8),
      `Web disable changed the Host identity: ${JSON.stringify(afterDisable)}`)

    // The same recognized Cookie pair that proved owner access while enabled
    // must remain valid after disable, so changing only its signature tests the
    // signature boundary rather than an unrecognized Cookie name.
    const disabledOwnerStatus = await requestFresh(`${record.origin}/api/pi-tui.web-control`, { headers: { cookie: browserCookie } })
    assert(disabledOwnerStatus.status === 200, `owner Web status after disable returned HTTP ${disabledOwnerStatus.status}`)
    const disabledOwnerPayload = JSON.parse(await disabledOwnerStatus.text())
    assert(disabledOwnerPayload.schema === 1 && disabledOwnerPayload.instanceId === instanceId
      && disabledOwnerPayload.state === 'disabled', 'owner Web status after disable did not prove the disabled state')

    const disabledForgedGet = await requestFresh(`${record.origin}/api/pi-tui.web-control`, { headers: { cookie: forgedBrowserCookie } })
    assert([401, 403].includes(disabledForgedGet.status),
      `signature-invalid Web GET after disable was not refused: HTTP ${disabledForgedGet.status}`)
    const disabledForgedGetText = await disabledForgedGet.text()
    assert(!/\benabled\b|\bdisabled\b|\btoken=/iu.test(disabledForgedGetText),
      'signature-invalid Web GET after disable projected Web state')
    assertExactLine(runCli(installation, ['web', 'status']), 'web=disabled', 'web status after signature-invalid GET')

    const disabledForgedEnable = await requestFresh(`${record.origin}/api/pi-tui.web-control`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: forgedBrowserCookie },
      body: JSON.stringify({ schema: 1, instanceId, op: 'enable' }),
    })
    assert([401, 403].includes(disabledForgedEnable.status),
      `signature-invalid Web enable was not refused: HTTP ${disabledForgedEnable.status}`)
    const disabledForgedEnableText = await disabledForgedEnable.text()
    assert(!/\benabled\b|\bdisabled\b|\btoken=/iu.test(disabledForgedEnableText),
      'signature-invalid Web enable projected Web state')
    assertExactLine(runCli(installation, ['web', 'status']), 'web=disabled', 'web status after signature-invalid enable')

    const afterDisableRoot = await requestFresh(`${record.origin}/`)
    assert(afterDisableRoot.status === 404, `the SPA root still answers after disable: HTTP ${afterDisableRoot.status}`)
    await afterDisableRoot.body?.cancel()
    // `/connect` remains the authenticated Host surface.
    const launch = readLaunch(dshHome, instanceId)
    const connectUrl = new URL(launch.connectUrl)
    connectUrl.searchParams.set('interactions', 'answer')
    const connect = await requestFresh(connectUrl.href)
    assert(connect.status === 302, `the official /connect surface stopped after Web disable: HTTP ${connect.status}`)
    await connect.body?.cancel()
    assertExactLine(runCli(installation, ['web', 'status']), 'web=disabled', 'web status after disable')

    // The token never leaks outside the one explicit `web url` stdout.
    const quiet = outputs.filter(output => !output.includes(urlLine.trim()))
    for (const output of quiet) {
      assert(!output.includes(token), 'the Web URL token leaked into another CLI output')
      assert(!output.includes('token='), 'a token parameter leaked into a non-URL CLI output')
    }
    const logs = runCli(installation, ['daemon', 'logs', '--lines', '200'])
    assert(!`${logs.stdout}${logs.stderr}`.includes(token), 'the Web URL token leaked into daemon logs')
    trace('m6-web-cli-disabled', { state: 'disabled', hostPid, instance: instanceId.slice(0, 8), spa: afterDisableRoot.status, connect: connect.status, tokenLeaked: false })

    // ── H. DS-01 (Linux qualification): a pruned noncritical payload must not own a live Host ──
    if (process.platform === 'linux') {
      const hostLogPath = join(dshHome, 'run', 'dsh-pi-tui', record.scopeId, 'host.log')
      assert((lstatSync(hostLogPath).mode & 0o777) === 0o600, 'the Host log did not inherit its private file boundary')
      const readyLine = readFileSync(hostLogPath, 'utf8').split('\n').find(line => line.trim() !== '')
      assert(typeof readyLine === 'string', 'the real Host log has no ready/source line')
      const healthyLogs = runCli(installation, ['daemon', 'logs', '--lines', '200'])
      assertExit(healthyLogs, 0, 'healthy daemon logs')
      assert((healthyLogs.stdout ?? '').includes(readyLine), 'daemon logs did not read the real Host log source')
      assert((healthyLogs.stdout ?? '').includes('[dsh-pi-tui daemon: host.log; retained; instance unverified]'),
        'healthy daemon logs did not label the fixed source')

      // The original Client path still attaches to this exact running Host. Its
      // exit must leave the independent Host alive, as before the damage.
      const attachedClient = new EntryProcess('client', entries.client, base)
      const attachedReady = await attachedClient.waitFor(
        outcome => outcome.m4a0 === 'ready' || outcome.m4a0 === 'failure',
        'DS-01 pre-damage Client ready',
        120_000,
      )
      assert(attachedReady.m4a0 === 'ready', `the pre-damage Client did not attach: ${JSON.stringify(attachedReady)}`)
      const attachedExit = await attachedClient.shutdown()
      assert(attachedExit.code === 0, `the pre-damage Client did not exit cleanly: ${JSON.stringify(attachedExit)}`)
      assert(readRecord(dshHome).instanceId === instanceId, 'the attached Client replaced the running Host')

      const damagedLink = join(installation.profilePackage, 'dist', 'ds01-v2-damaged.mjs')
      const missingTarget = join(installation.workDir, 'ds01-v2-missing-payload.mjs')
      assert(!existsSync(missingTarget), 'the DS-01 missing payload target unexpectedly exists')
      let damagedLinkExisted = true
      try { lstatSync(damagedLink) } catch (error) {
        if (error?.code !== 'ENOENT') throw error
        damagedLinkExisted = false
      }
      assert(!damagedLinkExisted, 'the DS-01 damage link path was already occupied')
      symlinkSync(missingTarget, damagedLink)
      assert(lstatSync(damagedLink).isSymbolicLink(), 'the DS-01 damage fixture is not a symlink')
      assert(readlinkSync(damagedLink) === missingTarget, 'the DS-01 damage fixture points at the wrong target')
      assert(!existsSync(damagedLink), 'the DS-01 damage fixture unexpectedly resolves')

      const damagedStatus = runCli(installation, ['daemon', 'status'])
      assertExit(damagedStatus, 0, 'daemon status with damaged payload')
      const damagedFields = statusFields(damagedStatus)
      assert(damagedFields.host === 'ready' && damagedFields.pid === String(hostPid)
        && damagedFields.instance === instanceId.slice(0, 8) && damagedFields.compatibility === 'unknown',
      `damaged status lost the Host identity or compatibility projection: ${JSON.stringify(damagedFields)}`)
      assert(damagedStatus.stderr === 'dsh-pi-tui daemon: warning: installed build fingerprint unavailable; compatibility is unknown\n',
        `damaged status emitted the wrong diagnostic: ${JSON.stringify(damagedStatus.stderr)}`)

      const damagedLogs = runCli(installation, ['daemon', 'logs', '--lines', '200'])
      assertExit(damagedLogs, 0, 'daemon logs with damaged payload')
      assert((damagedLogs.stdout ?? '').includes(readyLine), 'damaged-payload logs lost the real Host log source')
      assertExactLine(runCli(installation, ['web', 'status']), 'web=disabled', 'web status with damaged payload')
      assertExactLine(runCli(installation, ['acp', 'status']), 'acp=disabled', 'acp status with damaged payload')
      assertExactLine(runCli(installation, ['web', 'enable']), 'web=enabled', 'web enable with damaged payload')
      assertExactLine(runCli(installation, ['web', 'status']), 'web=enabled', 'web status after damaged enable')
      assertExactLine(runCli(installation, ['web', 'disable']), 'web=disabled', 'web disable after damaged enable')
      assertExactLine(runCli(installation, ['acp', 'enable']), 'acp=enabled', 'acp enable with damaged payload')
      assertExactLine(runCli(installation, ['acp', 'status']), 'acp=enabled', 'acp status after damaged enable')
      assertExactLine(runCli(installation, ['acp', 'disable']), 'acp=disabled', 'acp disable after damaged enable')

      const warm = runCli(installation, ['daemon', 'start'])
      assertExit(warm, 0, 'warm daemon start with damaged payload')
      const warmFields = statusFields(warm)
      assert(warmFields.host === 'ready' && warmFields.pid === String(hostPid)
        && warmFields.instance === instanceId.slice(0, 8) && warmFields.compatibility === 'unknown',
      `warm start did not reuse the exact damaged-payload Host: ${JSON.stringify(warmFields)}`)

      const damagedRestart = runCli(installation, ['daemon', 'restart'])
      assertExit(damagedRestart, 3, 'restart with damaged payload')
      assert(damagedRestart.stdout === '', 'a refused damaged-payload restart must print no success status')
      assert(/installed payload contains an unresolvable symlink/u.test(damagedRestart.stderr ?? ''),
        `damaged restart did not fail at strict build preflight: ${String(damagedRestart.stderr)}`)
      const afterRefusedRestart = readRecord(dshHome)
      assert(afterRefusedRestart.instanceId === instanceId && afterRefusedRestart.hostPid === hostPid,
        'a refused damaged-payload restart replaced or stopped the original Host')
      assert(recordPaths(dshHome).length === 1 && findIsolatedProcesses(dshHome).length === 1,
        'damaged-payload management created a second Host instance')
      trace('ds01-damaged-payload-ready', {
        hostPid,
        instance: instanceId.slice(0, 8),
        compatibility: 'unknown',
        restartRefused: true,
        singleHost: true,
      })

      // ── I. Stop the same instance, then prove cold start is still refused ──
      const stopped = runCli(installation, ['daemon', 'stop'])
      assertExit(stopped, 0, 'daemon stop with damaged payload')
      hostStarted = false
      assert(await waitGone(hostPid, 20_000), 'the original Host PID did not become terminal')
      assert(readKernelProcess(hostPid).kind === 'gone', 'the original Host kernel identity is not terminal')
      assert(recordPaths(dshHome).length === 0, 'the stopped Host left a published instance record')
      assert(findIsolatedProcesses(dshHome).length === 0, 'the stopped Host left an isolated process alive')

      // DS-02: diagnostics remain available after the real Host is terminal,
      // its record is gone and the current package still has damaged payload.
      const retainedHash = createHash('sha256').update(readFileSync(hostLogPath)).digest('hex')
      const retainedLogs = runCli(installation, ['daemon', 'logs', '--lines', '200'])
      assertExit(retainedLogs, 0, 'daemon logs after damaged-payload Host stop')
      assert((retainedLogs.stdout ?? '').includes('[dsh-pi-tui daemon: host.log; retained; instance unverified]'),
        'retained logs did not identify the fixed source and unverified instance')
      assert((retainedLogs.stdout ?? '').includes(readyLine), 'retained logs lost the real ready line')
      assert(!`${retainedLogs.stdout}${retainedLogs.stderr}`.includes(token), 'the Web URL token leaked into retained logs')
      assert(createHash('sha256').update(readFileSync(hostLogPath)).digest('hex') === retainedHash,
        'reading retained logs changed the source file')
      assert(recordPaths(dshHome).length === 0 && findIsolatedProcesses(dshHome).length === 0,
        'reading retained logs created a Host or registry record')

      const movedLog = `${hostLogPath}.ds02-unavailable`
      assert(!existsSync(movedLog), 'the DS-02 temporary log path unexpectedly exists')
      renameSync(hostLogPath, movedLog)
      try {
        const noSource = runCli(installation, ['daemon', 'logs', '--lines', '200'])
        assertExit(noSource, 4, 'daemon logs with no retained source')
        assert(noSource.stdout === '', 'a no-source log command must print no header or marker')
        assert(/LOG_SOURCE_UNAVAILABLE/u.test(noSource.stderr ?? ''), 'a no-source log command omitted its stable error')
        assert(!existsSync(hostLogPath) && recordPaths(dshHome).length === 0 && findIsolatedProcesses(dshHome).length === 0,
          'a no-source log command created a log, Host or registry record')
      } finally {
        renameSync(movedLog, hostLogPath)
      }
      result.ds02FaultLogs = 'PASS'
      trace('ds02-retained-logs', { hostTerminal: true, records: 0, damagedPayload: true, retainedRead: true, noSourceExit: 4 })

      const stoppedDamaged = runCli(installation, ['daemon', 'status'])
      assertExit(stoppedDamaged, 0, 'status after damaged-payload stop')
      const stoppedFields = statusFields(stoppedDamaged)
      assert(stoppedFields.host === 'stopped' && stoppedFields.compatibility === 'none',
        `stopped damaged status invented a build comparison: ${JSON.stringify(stoppedFields)}`)
      assert(stoppedDamaged.stderr === '', 'stopped damaged status emitted a fingerprint warning without a comparison target')
      const refusedCold = runCli(installation, ['daemon', 'start'])
      assertExit(refusedCold, 3, 'cold start with damaged payload')
      assert(refusedCold.stdout === '', 'a refused damaged-payload cold start printed success')
      assert(recordPaths(dshHome).length === 0 && findIsolatedProcesses(dshHome).length === 0,
        'a refused damaged-payload cold start created a Host')

      unlinkSync(damagedLink)
      const restored = runCli(installation, ['daemon', 'start'])
      assertExit(restored, 0, 'cold start after removing the damage')
      hostStarted = true
      const restoredFields = statusFields(restored)
      const restoredRecord = readRecord(dshHome)
      assert(restoredFields.host === 'ready' && restoredRecord.instanceId !== instanceId,
        'the restored cold start did not create a new Host instance')
      recordProcessIdentity?.({
        role: 'host',
        pid: restoredRecord.hostPid,
        instanceId: restoredRecord.instanceId,
        scopeId: restoredRecord.scopeId,
        kernelUniqueId: restoredRecord.schema === 2 ? restoredRecord.hostKernelIdentity.uniqueId : restoredRecord.hostStarttime,
      })
      const restoredStop = runCli(installation, ['daemon', 'stop'])
      assertExit(restoredStop, 0, 'stop after restored cold start')
      hostStarted = false
      assert(await waitGone(restoredRecord.hostPid, 20_000), 'the restored Host PID did not become terminal')
      assert(readKernelProcess(restoredRecord.hostPid).kind === 'gone', 'the restored Host kernel identity is not terminal')
      assert(recordPaths(dshHome).length === 0 && findIsolatedProcesses(dshHome).length === 0,
        'the restored Host was not quiescent after stop')
      result.ds01DamagedPayload = 'PASS'
      trace('ds01-damaged-payload-recovered', { restoredInstance: restoredRecord.instanceId.slice(0, 8), terminal: true })
    } else {
      const stopped = runCli(installation, ['daemon', 'stop'])
      assertExit(stopped, 0, 'daemon stop')
      hostStarted = false
      const afterStop = runCli(installation, ['web', 'status'])
      assertExit(afterStop, 3, 'web status after Host stop')
      assert(afterStop.stdout === '', 'web status after Host stop must print nothing on stdout')
      assert(/^dsh-pi-tui web: HOST_NOT_RUNNING: /u.test(afterStop.stderr ?? ''),
        'web status after Host stop did not report HOST_NOT_RUNNING')
      result.ds01DamagedPayload = 'NOT_RUN'
      result.ds02FaultLogs = 'NOT_RUN'
    }
  } catch (error) {
    result.status = 'FAILED'
    result.headlessCli = 'FAILED'
    throw error
  } finally {
    if (hostStarted) {
      try { runCli(installation, ['daemon', 'stop']) } catch { /* global cleanup owns the isolated home */ }
    }
  }
  return result
}
