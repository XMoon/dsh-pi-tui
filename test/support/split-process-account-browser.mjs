import { createHash } from 'node:crypto'
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { createServer } from 'node:http'
import { createRequire } from 'node:module'
import { dirname, isAbsolute, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

const ACCOUNT_GRANT = 'p3b-account-grant'
const F7B_ACCOUNT_GRANT = 'f7b-account-token-sentinel-20261112'
const ACCOUNT_PROFILE = 'M6 Account'
const BROWSER_CLOSE_TIMEOUT_MS = 10_000

function assert(condition, message) {
  if (!condition) throw new Error(message)
}

function browserInputs() {
  const root = process.env.SPLIT_PROCESS_PLAYWRIGHT_ROOT
  const browsers = process.env.SPLIT_PROCESS_PLAYWRIGHT_BROWSERS ?? (root === undefined ? undefined : join(root, 'browsers'))
  assert(typeof root === 'string' && root !== '' && isAbsolute(root),
    'INPUT_UNQUALIFIED: SPLIT_PROCESS_PLAYWRIGHT_ROOT must be an absolute path')
  assert(typeof browsers === 'string' && browsers !== '' && isAbsolute(browsers),
    'INPUT_UNQUALIFIED: SPLIT_PROCESS_PLAYWRIGHT_BROWSERS must be an absolute path')
  let canonicalRoot
  let canonicalBrowsers
  try {
    canonicalRoot = realpathSync(root)
    canonicalBrowsers = realpathSync(browsers)
  } catch (error) {
    throw new Error(`INPUT_UNQUALIFIED: configured Browser tool paths are not readable (${String(error?.code ?? 'unknown')})`)
  }
  process.env.PLAYWRIGHT_BROWSERS_PATH = canonicalBrowsers
  const chromiumLibs = process.env.SPLIT_PROCESS_CHROMIUM_LIBS
  if (chromiumLibs !== undefined && chromiumLibs !== '') {
    process.env.LD_LIBRARY_PATH = `${chromiumLibs}${process.env.LD_LIBRARY_PATH === undefined ? '' : `:${process.env.LD_LIBRARY_PATH}`}`
  }
  assert(statSync(canonicalRoot).isDirectory(), 'INPUT_UNQUALIFIED: Playwright root is not a directory')
  assert(statSync(canonicalBrowsers).isDirectory(), 'INPUT_UNQUALIFIED: Playwright browsers path is not a directory')
  const require = createRequire(join(canonicalRoot, 'package.json'))
  const playwright = require('playwright')
  const packageJson = require('playwright/package.json')
  const playwrightRequire = createRequire(require.resolve('playwright'))
  const corePath = dirname(playwrightRequire.resolve('playwright-core'))
  const browserJson = JSON.parse(readFileSync(join(corePath, 'browsers.json'), 'utf8'))
  const chromium = browserJson.browsers.find(browser => browser.name === 'chromium')
  assert(typeof chromium?.revision === 'string' && typeof chromium.browserVersion === 'string',
    'INPUT_UNQUALIFIED: Playwright has no paired Chromium browser entry')
  assert(typeof playwright.chromium.launchServer === 'function' && typeof playwright.chromium.connect === 'function',
    'INPUT_UNQUALIFIED: the installed Playwright lacks launchServer/connect')
  const executablePath = playwright.chromium.executablePath()
  assert(executablePath.includes(`chromium-${chromium.revision}`) || executablePath.includes(`chromium_headless_shell-${chromium.revision}`),
    'INPUT_UNQUALIFIED: Playwright did not resolve the matching Chromium executable')
  assert(existsSync(executablePath), 'INPUT_UNQUALIFIED: the Chromium executable is absent')
  return {
    root: canonicalRoot,
    browsers: canonicalBrowsers,
    playwright,
    versions: {
      playwright: packageJson.version,
      chromiumRevision: chromium.revision,
      chromiumVersion: chromium.browserVersion,
    },
  }
}

export function assertAccountBrowserInput() {
  browserInputs()
}

function reply(response, data) {
  response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
  response.end(JSON.stringify({ code: 0, data: { biz_code: 0, biz_data: data } }))
}

export function createAccountPlatform({ expectedDshVersion, onCheckpoint } = {}) {
  assert(typeof expectedDshVersion === 'string' && expectedDshVersion !== '',
    'the Account Platform requires the installed DSH version')
  const attempts = new Map()
  let currentAttempt
  let sequence = 0
  const startedAt = Date.now()
  const authInitAt = []
  let closing = false
  let closePromise
  let heldAuthorize
  let heldAuthorizeRelease
  let authorizeAdmissionClosed = false
  const sockets = new Set()
  const httpHandlers = new Set()
  const failures = []
  const facts = {
    authInitCount: 0,
    authInitAt: [],
    currentStateLength: null,
    authorizeCount: 0,
    authorizeStateLength: null,
    authorizeHeldCount: 0,
    exchangeCount: 0,
    exchangeValidCount: 0,
    wrongCodeRejected: false,
    authorizeStateUnknownCount: 0,
    exchangeStateMismatchCount: 0,
    exchangeStateLength: null,
    exchangePkceMismatchCount: 0,
    exchangeRedirectMismatchCount: 0,
    cancelCount: 0,
    cancelValidCount: 0,
    profileCount: 0,
    balanceCount: 0,
    modelCount: 0,
    messageCount: 0,
    messageClosed: false,
    notificationCount: 0,
    logoutCount: 0,
    clientVersionMismatchCount: 0,
    failureCount: 0,
    heldRequestActive: false,
    heldRequestInterrupted: false,
    handlerCount: 0,
    openSockets: 0,
    listenerClosed: false,
    closeSettled: false,
  }

  const server = createServer((request, response) => {
    sockets.add(request.socket)
    request.socket.once('close', () => sockets.delete(request.socket))
    const handlerPromise = (async () => {
      const chunks = []
      for await (const chunk of request) chunks.push(chunk)
      const bodyText = Buffer.concat(chunks).toString('utf8')
      const url = new URL(request.url ?? '/', 'http://127.0.0.1')
      const version = request.headers['x-client-version']
      if (url.pathname.startsWith('/auth-api/') || url.pathname.startsWith('/api/v0/')) {
        if (version !== expectedDshVersion) facts.clientVersionMismatchCount += 1
      }
      const origin = `http://127.0.0.1:${String(server.address().port)}`
      if (request.method === 'POST' && url.pathname === '/auth-api/v0/dsh/auth_init') {
        const input = JSON.parse(bodyText)
        const state = input.state
        assert(typeof state === 'string' && state !== '', 'auth_init state is absent')
        assert(input.code_challenge_method === 'S256', 'auth_init did not use S256')
        assert(input.login_source === 'web', 'auth_init did not use the web login source')
        const redirect = new URL(input.redirect_uri)
        assert(redirect.hostname === '127.0.0.1' && redirect.pathname === '/oauth/callback',
          'auth_init did not use the Host loopback callback')
        const attempt = {
          state,
          challenge: input.code_challenge,
          redirectUri: input.redirect_uri,
          authorizeId: `p3b-authorize-${String(++sequence)}`,
          code: `p3b-code-${String(sequence)}`,
          exchangeValid: false,
          pkceValid: false,
          redirectValid: false,
        }
        attempts.set(state, attempt)
        currentAttempt = attempt
        facts.currentStateLength = state.length
        facts.authInitCount += 1
        authInitAt.push(Date.now() - startedAt)
        facts.authInitAt = [...authInitAt]
        attempt.authorizeUrl = `${origin}/dsh/authorize?state=${encodeURIComponent(state)}`
        reply(response, {
          authorize_url: attempt.authorizeUrl,
          authorize_id: attempt.authorizeId,
          expires_in: 300,
        })
        return
      }
      if (request.method === 'GET' && url.pathname === '/dsh/authorize') {
        const state = url.searchParams.get('state')
        facts.authorizeStateLength = state?.length ?? null
        facts.authorizeCount += 1
        if (authorizeAdmissionClosed) {
          facts.heldRequestInterrupted = true
          if (!response.destroyed) response.destroy()
          return
        }
        const attempt = attempts.get(state)
        if (attempt === undefined) {
          facts.authorizeStateUnknownCount += 1
          response.writeHead(400, { 'cache-control': 'no-store' }).end()
          return
        }
        if (heldAuthorize === undefined) {
          const callback = new URL(attempt.redirectUri)
          callback.searchParams.set('code', attempt.code)
          callback.searchParams.set('state', state)
          response.writeHead(302, { location: callback.href, 'cache-control': 'no-store' }).end()
          return
        }
        const held = heldAuthorize
        heldAuthorize = undefined
        held.response = response
        held.request = request
        facts.heldRequestActive = true
        facts.authorizeHeldCount += 1
        onCheckpoint?.('account-browser-request-active', {
          workerPid: process.pid,
          requestEntered: true,
          browserPid: held.browserPid ?? null,
          browserBirth: held.browserBirth ?? null,
        })
        await new Promise(resolve => { heldAuthorizeRelease = resolve })
        if (closing || authorizeAdmissionClosed) {
          facts.heldRequestInterrupted = true
          if (!response.destroyed) response.destroy()
          return
        }
        const callback = new URL(attempt.redirectUri)
        callback.searchParams.set('code', attempt.code)
        callback.searchParams.set('state', state)
        response.writeHead(302, { location: callback.href, 'cache-control': 'no-store' }).end()
        return
      }
      if (request.method === 'POST' && url.pathname === '/auth-api/v0/dsh/auth_exchange') {
        const input = JSON.parse(bodyText)
        facts.exchangeStateLength = null
        const attempt = currentAttempt
        if (attempt === undefined) {
          facts.exchangeStateMismatchCount += 1
          response.writeHead(400, { 'content-type': 'application/json', 'cache-control': 'no-store' })
            .end(JSON.stringify({ code: 1, data: { biz_code: 1, biz_msg: 'invalid test authorization' } }))
          return
        }
        const derived = createHash('sha256').update(input.code_verifier).digest('base64url')
        const validPkce = derived === attempt.challenge
        const validRedirect = input.redirect_uri === attempt.redirectUri
        const validCode = input.code === attempt.code
        if (!validPkce) facts.exchangePkceMismatchCount += 1
        if (!validRedirect) facts.exchangeRedirectMismatchCount += 1
        attempt.pkceValid = validPkce
        attempt.redirectValid = validRedirect
        attempt.exchangeValid = validCode && validPkce && validRedirect
        facts.exchangeCount += 1
        if (!validCode && validPkce && validRedirect) facts.wrongCodeRejected = true
        if (!attempt.exchangeValid) {
          response.writeHead(400, { 'content-type': 'application/json', 'cache-control': 'no-store' })
            .end(JSON.stringify({ code: 1, data: { biz_code: 1, biz_msg: 'invalid test authorization' } }))
          return
        }
        facts.exchangeValidCount += 1
        reply(response, {
          token: ACCOUNT_GRANT,
          authorized_url: `${origin}/dsh/authorized`,
          user: { id: 'p3b-account-id', email: 'qa@p3b.invalid', id_profile: { name: ACCOUNT_PROFILE, picture: null } },
        })
        return
      }
      if (request.method === 'GET' && url.pathname === '/dsh/authorized') {
        response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
          .end('<!doctype html><title>Authorization complete</title><p>Authorization complete.</p>')
        return
      }
      if (url.pathname === '/models') {
        assert(request.headers['x-dsh-auth-token'] === ACCOUNT_GRANT || request.headers['x-dsh-auth-token'] === F7B_ACCOUNT_GRANT,
          'the model catalog request did not use the synthetic Account grant')
        facts.modelCount += 1
        response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
          .end(JSON.stringify({ data: [{
            id: 'deepseek-flash',
            name: 'DeepSeek Flash',
            context_window: 32768,
            max_output_tokens: 4096,
            input_modalities: ['text'],
            output_modalities: ['text'],
            api_capabilities: { anthropic_messages: { system_prompt_update: 'in-history', tool_update: 'addition-only' } },
          }] }))
        return
      }
      if (request.method === 'POST' && (
        url.pathname === '/anthropic/v1/messages'
        || url.pathname === '/v1/chat/completions'
        || url.pathname === '/chat/completions'
      )) {
        assert(request.headers['x-dsh-auth-token'] === ACCOUNT_GRANT || request.headers['x-dsh-auth-token'] === F7B_ACCOUNT_GRANT,
          'the model request did not use the synthetic Account grant')
        assert(JSON.parse(bodyText).model === 'deepseek-flash', 'the model request did not select deepseek-flash')
        facts.messageCount += 1
        facts.heldRequestActive = true
        response.writeHead(200, {
          'content-type': 'text/event-stream',
          'cache-control': 'no-store',
          connection: 'keep-alive',
        })
        response.flushHeaders()
        response.once('close', () => {
          facts.messageClosed = true
          facts.heldRequestActive = false
        })
        return
      }
      if (request.method === 'GET' && url.pathname === '/auth-api/v0/users/current') {
        assert(request.headers['x-dsh-auth-token'] === ACCOUNT_GRANT || request.headers['x-dsh-auth-token'] === F7B_ACCOUNT_GRANT,
          'the profile request did not use the synthetic Account grant')
        facts.profileCount += 1
        reply(response, {
          id: 'p3b-account-id',
          email: 'qa@p3b.invalid',
          id_profile: { name: ACCOUNT_PROFILE, picture: null },
        })
        return
      }
      if (request.method === 'GET' && url.pathname === '/api/v0/users/get_user_summary') {
        facts.balanceCount += 1
        reply(response, {
          normal_wallets: [{ currency: 'CNY', balance: '12.50' }],
          bonus_wallets: [{ currency: 'CNY', balance: '3.0000' }],
        })
        return
      }
      if (request.method === 'GET' && url.pathname === '/api/v0/users/notifications/list') {
        assert(request.headers['x-dsh-auth-token'] === ACCOUNT_GRANT || request.headers['x-dsh-auth-token'] === F7B_ACCOUNT_GRANT,
          'the notifications request did not use the synthetic Account grant')
        facts.notificationCount += 1
        reply(response, { next_poll_after: 60, notifications: [] })
        return
      }
      if (request.method === 'POST' && url.pathname === '/auth-api/v0/users/logout') {
        assert(request.headers['x-dsh-auth-token'] === ACCOUNT_GRANT || request.headers['x-dsh-auth-token'] === F7B_ACCOUNT_GRANT,
          'the logout request did not use the synthetic Account grant')
        facts.logoutCount += 1
        reply(response, {})
        return
      }
      if (request.method === 'POST' && url.pathname === '/auth-api/v0/dsh/auth_cancel') {
        const input = JSON.parse(bodyText)
        const derived = createHash('sha256').update(input.code_verifier).digest('base64url')
        const valid = currentAttempt !== undefined
          && input.authorize_id === currentAttempt.authorizeId
          && derived === currentAttempt.challenge
        facts.cancelCount += 1
        if (valid) facts.cancelValidCount += 1
        reply(response, {})
        return
      }
      response.writeHead(404, { 'cache-control': 'no-store' }).end()
    })()
    const handler = handlerPromise.catch(() => {
      if (!closing) facts.failureCount += 1
      if (!response.headersSent) response.writeHead(500, { 'cache-control': 'no-store' }).end()
      else response.destroy()
    })
    httpHandlers.add(handler)
    void handler.finally(() => httpHandlers.delete(handler)).catch(() => undefined)
  })

  return {
    async start() {
      await new Promise((resolve, reject) => {
        server.once('error', reject)
        server.listen(0, '127.0.0.1', resolve)
      })
      return `http://127.0.0.1:${String(server.address().port)}`
    },
    get origin() {
      return `http://127.0.0.1:${String(server.address().port)}`
    },
    observation() {
      return { ...facts, openSockets: sockets.size }
    },
    holdAuthorize(browserIdentity) {
      assert(heldAuthorize === undefined, 'an authorize request is already held')
      heldAuthorize = { ...browserIdentity }
    },
    interruptHeldAuthorize() {
      authorizeAdmissionClosed = true
      heldAuthorizeRelease?.()
      heldAuthorizeRelease = undefined
      if (heldAuthorize?.response !== undefined && !heldAuthorize.response.destroyed) {
        heldAuthorize.response.destroy()
        facts.heldRequestInterrupted = true
      }
    },
    matchesCurrentAuthorizeUrl(candidate) {
      if (currentAttempt === undefined || typeof candidate !== 'string') return false
      try {
        return new URL(candidate).href === currentAttempt.authorizeUrl
      } catch {
        return false
      }
    },
    async callback(kind, hostOrigin) {
      const callback = new URL('/oauth/callback', hostOrigin)
      assert(callback.hostname === '127.0.0.1', 'the Account callback origin is not loopback')
      if (kind === 'wrong-state') {
        callback.searchParams.set('code', 'p3b-wrong-state-code')
        callback.searchParams.set('state', 'p3b-wrong-state')
      } else {
        assert(kind === 'wrong-code', 'unknown Account callback control')
        assert(currentAttempt !== undefined, 'there is no current Account attempt')
        callback.searchParams.set('code', 'p3b-wrong-code')
        callback.searchParams.set('state', currentAttempt.state)
      }
      return await fetch(callback, { redirect: 'manual' })
    },
    async close() {
      if (closePromise !== undefined) return await closePromise
      closing = true
      closePromise = (async () => {
        heldAuthorizeRelease?.()
        heldAuthorizeRelease = undefined
        if (heldAuthorize?.response !== undefined && !heldAuthorize.response.destroyed) {
          heldAuthorize.response.destroy()
          facts.heldRequestInterrupted = true
        }
        for (const socket of sockets) socket.destroy()
        server.closeAllConnections()
        if (server.listening) {
          await new Promise((resolve, reject) => server.close(error => error === undefined ? resolve() : reject(error)))
        }
        const handlers = [...httpHandlers]
        await Promise.allSettled(handlers)
        facts.listenerClosed = !server.listening
        facts.heldRequestActive = false
        facts.handlerCount = httpHandlers.size
        facts.openSockets = sockets.size
        facts.closeSettled = facts.listenerClosed && facts.openSockets === 0
        assert(facts.closeSettled, 'the controlled Account Platform did not reach a joined terminal')
        assert(facts.failureCount === 0, 'the controlled Account Platform rejected an owned request')
      })()
      return await closePromise
    },
  }
}

export function createAccountBrowser({ platform, captureKernelIdentity, browserProcessTerminal, onCheckpoint } = {}) {
  const facts = {
    launchInvoked: false,
    launchPending: false,
    launchSettled: false,
    launchFailed: false,
    browserPid: null,
    browserBirth: null,
    browserClosed: false,
    browserTerminal: 'open',
    browserGone: false,
    navigationPending: false,
    navigationSettled: false,
    closeConfirmationSettled: null,
    browserForcedClose: false,
    toolVersions: null,
    operationsJoined: 0,
  }
  let inputs
  let launchPromise
  let browserServer
  let browser
  let context
  let navigationPromise
  let closePromise
  let admissionOpen = true
  const operations = new Set()

  function track(operation) {
    if (!admissionOpen) throw new Error('the Browser resource admission is closed')
    let resolveOperation
    let rejectOperation
    const promise = new Promise((resolve, reject) => {
      resolveOperation = resolve
      rejectOperation = reject
    })
    operations.add(promise)
    void promise.finally(() => operations.delete(promise)).catch(() => undefined)
    try {
      resolveOperation(operation())
    } catch (error) {
      rejectOperation(error)
    }
    return promise
  }

  const publish = (point = 'account-browser-state') => onCheckpoint?.(point, {
    workerPid: process.pid,
    ...facts,
    platform: platform.observation(),
  })

  const waitForBrowserTerminal = async () => {
    assert(typeof browserProcessTerminal === 'function', 'the Browser has no kernel terminal observer')
    const deadline = Date.now() + BROWSER_CLOSE_TIMEOUT_MS
    for (;;) {
      const terminal = browserProcessTerminal(facts.browserPid, facts.browserBirth)
      facts.browserTerminal = terminal
      if (terminal === 'gone' || terminal === 'reused') return terminal
      if (Date.now() >= deadline) throw new Error(`the Browser process terminal state is ${terminal}`)
      await sleep(50)
    }
  }

  const closeBrowserResource = async (resource, label, abnormal, closePromises) => {
    const promise = Promise.resolve().then(() => resource.close())
    closePromises.push(promise)
    if (!abnormal) {
      await promise
      return false
    }
    let timer
    let timedOut = false
    try {
      await Promise.race([
        promise,
        new Promise((resolve, reject) => {
          timer = setTimeout(() => {
            timedOut = true
            reject(new Error(`${label} close did not settle within ${String(BROWSER_CLOSE_TIMEOUT_MS)}ms`))
          }, BROWSER_CLOSE_TIMEOUT_MS)
        }),
      ])
      return false
    } catch (error) {
      if (!timedOut) throw error
      return true
    } finally {
      clearTimeout(timer)
    }
  }

  const ensureStarted = async () => {
    if (browserServer !== undefined) return
    if (launchPromise !== undefined) return await launchPromise
    inputs ??= browserInputs()
    facts.toolVersions = inputs.versions
    facts.launchPending = true
    facts.launchInvoked = true
    launchPromise = track(async () => {
      let server
      try {
        server = await inputs.playwright.chromium.launchServer({
          host: '127.0.0.1',
          port: 0,
          headless: true,
        })
      } catch (error) {
        facts.launchFailed = true
        facts.launchPending = false
        publish()
        throw error
      }
      browserServer = server
      facts.launchSettled = true
      facts.launchPending = false
      publish()
      const child = server.process()
      facts.browserPid = child.pid
      facts.browserBirth = captureKernelIdentity?.(child.pid) ?? null
      assert(facts.browserBirth !== null, 'the Browser process has no captured kernel identity')
      publish()
      return server
    })
    publish('account-browser-launch-pending')
    return await launchPromise
  }

  const openPage = async () => {
    await ensureStarted()
    return await track(async () => {
      if (context !== undefined) {
        const ownedContext = context
        await ownedContext.close()
        context = undefined
      }
      if (browser !== undefined) {
        const ownedBrowser = browser
        await ownedBrowser.close()
        browser = undefined
      }
      browser = await inputs.playwright.chromium.connect(browserServer.wsEndpoint())
      context = await browser.newContext({ viewport: { width: 1400, height: 900 } })
      return await context.newPage()
    })
  }


  return {
    async prepare() {
      await ensureStarted()
      return facts
    },
    async completeOAuth(authorizeUrl, { holdRequest = false } = {}) {
      return await track(async () => {
        const url = new URL(authorizeUrl)
        assert(url.origin === platform.origin && url.pathname === '/dsh/authorize'
          && platform.matchesCurrentAuthorizeUrl(url.href),
        'the Browser did not receive the exact current Platform attempt')
        if (holdRequest) platform.holdAuthorize({ browserPid: facts.browserPid, browserBirth: facts.browserBirth })
        const page = await openPage()
        facts.navigationPending = true
        publish()
        navigationPromise = page.goto(url.href, { waitUntil: 'load', timeout: 60_000 })
        try {
          const response = await navigationPromise
          assert(response?.status() === 200, 'the Browser callback chain did not reach the authorized page')
          await page.waitForURL(url => new URL(url).pathname === '/dsh/authorized', { timeout: 30_000 })
          await page.getByText('Authorization complete.', { exact: true }).waitFor({ timeout: 30_000 })
          return true
        } catch {
          throw new Error('the Browser authorization navigation did not settle successfully')
        } finally {
          facts.navigationPending = false
          facts.navigationSettled = true
          publish()
        }
      })
    },
    async readWebAccountMenu(authenticatedUrl) {
      return await track(async () => {
        const url = new URL(authenticatedUrl)
        assert(url.protocol === 'http:' && url.hostname === '127.0.0.1' && url.pathname === '/',
          'the Web Account URL is not the current loopback Host index')
        const page = await openPage()
        let response
        try {
          response = await page.goto(url.href, { waitUntil: 'load', timeout: 60_000 })
        } catch {
          throw new Error('the authenticated Host Web index did not load')
        }
        assert(response?.status() === 200, 'the authenticated Host Web index did not load')
        const control = await page.evaluate(spec => {
          const candidates = [...document.querySelectorAll('button')].filter(node => {
            const label = (node.getAttribute('aria-label') ?? '').trim()
            const text = (node.textContent ?? '').replace(/\s+/gu, ' ').trim()
            return (spec.aria !== undefined && label === spec.aria)
              || (spec.text !== undefined && text === spec.text)
          })
          for (const node of candidates) {
            const rect = node.getBoundingClientRect()
            if (rect.width > 0 && rect.height >= 20) {
              return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 }
            }
          }
          return null
        }, { aria: 'Account menu' })
        const point = control ?? await page.evaluate(spec => {
          const candidates = [...document.querySelectorAll('button')].filter(node =>
            (node.textContent ?? '').replace(/\s+/gu, ' ').trim() === spec.text)
          for (const node of candidates) {
            const rect = node.getBoundingClientRect()
            if (rect.width > 0 && rect.height >= 20) {
              return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 }
            }
          }
          return null
        }, { text: 'More' })
        assert(point !== null, 'the Web shell has no Account menu control')
        await page.mouse.click(point.x, point.y)
        await page.getByText('Sign out').first().waitFor({ timeout: 30_000 })
        return { signedOutVisible: true }
      })
    },
    observation() {
      return { ...facts, platform: platform.observation() }
    },
    async close({ abnormal = false } = {}) {
      if (closePromise !== undefined) return await closePromise
      admissionOpen = false
      closePromise = (async () => {
        platform.interruptHeldAuthorize()
        const producers = [...new Set([launchPromise, navigationPromise, ...operations]
          .filter(promise => promise !== undefined))]
        await Promise.allSettled(producers)
        facts.operationsJoined = producers.length
        launchPromise = undefined
        navigationPromise = undefined
        if (browserServer !== undefined) {
          const child = browserServer.process()
          if (child.pid !== facts.browserPid) throw new Error('the BrowserServer process handle is not the captured Browser')
        }
        const closePromises = []
        let forced = false
        if (context !== undefined) {
          forced = await closeBrowserResource(context, 'Browser context', abnormal, closePromises)
        }
        if (!forced && browser !== undefined) {
          forced = await closeBrowserResource(browser, 'Browser connection', abnormal, closePromises)
        }
        if (!forced && browserServer !== undefined) {
          forced = await closeBrowserResource(browserServer, 'BrowserServer', abnormal, closePromises)
        }
        if (forced) {
          facts.browserForcedClose = true
          assert(browserServer !== undefined, 'the forced Browser terminal has no owned BrowserServer')
          assert(typeof browserProcessTerminal === 'function', 'the Browser has no kernel terminal observer')
          const child = browserServer.process()
          if (child.pid !== facts.browserPid) throw new Error('the forced Browser terminal handle is not the captured Browser')
          const before = browserProcessTerminal(facts.browserPid, facts.browserBirth)
          facts.browserTerminal = before
          if (before === 'live') {
            try {
              if (child.kill('SIGKILL') === false) throw new Error('the owned Browser process signal was not sent')
            } catch (error) {
              if (error?.code !== 'ESRCH') throw error
            }
          } else if (before !== 'gone' && before !== 'reused') {
            throw new Error(`the owned Browser process identity is ${before} before the forced signal`)
          }
          await waitForBrowserTerminal()
          // The forced process terminal is the owned proof. A public close that
          // was already hung on the same resource is allowed to stay unsettled;
          // record that fact instead of waiting on that confirmation forever.
          let timer
          let settled = true
          try {
            await Promise.race([
              Promise.allSettled(closePromises),
              new Promise(resolve => {
                timer = setTimeout(() => {
                  settled = false
                  resolve()
                }, BROWSER_CLOSE_TIMEOUT_MS)
              }),
            ])
          } finally {
            clearTimeout(timer)
          }
          facts.closeConfirmationSettled = settled
          // A forced process terminal alone does not prove that the acquired
          // connection/context/server resources reached their own terminal.
          if (!settled) {
            throw new Error('the forced Browser close did not confirm the owned connection and server terminal')
          }
        } else if (browserServer !== undefined) {
          await waitForBrowserTerminal()
          facts.closeConfirmationSettled = true
        } else if (facts.browserPid === null) {
          facts.browserTerminal = 'not-launched'
          facts.closeConfirmationSettled = true
        } else {
          throw new Error('the captured Browser process has no owned BrowserServer')
        }
        facts.browserGone = true
        browserServer = undefined
        context = undefined
        browser = undefined
        facts.browserClosed = true
        facts.navigationPending = false
        publish()
      })()
      return await closePromise
    },
  }
}
