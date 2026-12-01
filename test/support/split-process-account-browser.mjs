/**
 * The DeepSeek Account consumer of the ONE Supervisor-owned Browser resource.
 *
 * The controlled OAuth Platform and the Account business workflow stay here;
 * launch, connection, context, page and close ownership belong to
 * `split-process-browser.mjs`, which the Web consumer shares. The Account
 * facade keeps its existing replacement semantics: every OAuth/web-menu action
 * opens a fresh connection/context/page and joins its producers on close.
 *
 * This module must not expose a Page, connection, URL or selector through the
 * Worker IPC.
 *
 * @module support/split-process-account-browser
 */

import { createHash } from 'node:crypto'
import { createServer } from 'node:http'

import { assertBrowserInput, createBrowserResource } from './split-process-browser.mjs'

const ACCOUNT_GRANT = 'p3b-account-grant'
const F7B_ACCOUNT_GRANT = 'f7b-account-token-sentinel-20261112'
const ACCOUNT_PROFILE = 'M6 Account'

function assert(condition, message) {
  if (!condition) throw new Error(message)
}

export function assertAccountBrowserInput() {
  assertBrowserInput()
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

/**
 * The Account facade over the shared Browser resource.
 *
 * `browser` defaults to a resource created for this facade; the Supervisor
 * passes the ONE shared resource so Account and Web cannot own two Chromium
 * launches. The Account action semantics keep the existing replacement rule:
 * each call opens a fresh connection/context/page.
 */
export function createAccountBrowser({
  platform,
  captureKernelIdentity,
  browserProcessTerminal,
  onCheckpoint,
  browser,
} = {}) {
  const resource = browser ?? createBrowserResource({
    checkpointPrefix: 'account-browser',
    captureKernelIdentity,
    browserProcessTerminal,
    onCheckpoint: (point, detail) => publish(point, detail),
  })
  const facts = {
    navigationPending: false,
    navigationSettled: false,
  }
  let context

  const publish = (point = 'account-browser-state', detail) => {
    const browserFacts = resource.observation()
    onCheckpoint?.(point, {
      workerPid: process.pid,
      ...browserFacts,
      ...facts,
      browserForcedClose: browserFacts.browserForcedClose === true,
      closeConfirmationSettled: browserFacts.closeConfirmationSettled ?? null,
      ...(detail ?? {}),
      platform: platform.observation(),
    })
  }

  const openPage = async () => {
    if (context !== undefined) {
      const ownedContext = context
      context = undefined
      await resource.closeContext(ownedContext)
    }
    await resource.disposeConnection?.()
    context = await resource.newContext({ viewport: { width: 1400, height: 900 } })
    return await resource.newPage(context)
  }

  return {
    async prepare() {
      await resource.prepare()
      publish('account-browser-state')
      return this.observation()
    },
    async completeOAuth(authorizeUrl, { holdRequest = false } = {}) {
      return await resource.track(async () => {
        const url = new URL(authorizeUrl)
        assert(url.origin === platform.origin && url.pathname === '/dsh/authorize'
          && platform.matchesCurrentAuthorizeUrl(url.href),
        'the Browser did not receive the exact current Platform attempt')
        if (holdRequest) platform.holdAuthorize({
          browserPid: resource.observation().browserPid,
          browserBirth: resource.observation().browserBirth,
        })
        const ownedPage = await openPage()
        facts.navigationPending = true
        publish()
        const navigation = ownedPage.goto(url.href, { waitUntil: 'load', timeout: 60_000 })
        try {
          const response = await navigation
          assert(response?.status() === 200, 'the Browser callback chain did not reach the authorized page')
          await ownedPage.waitForURL(candidate => new URL(candidate).pathname === '/dsh/authorized', { timeout: 30_000 })
          await ownedPage.getByText('Authorization complete.', { exact: true }).waitFor({ timeout: 30_000 })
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
      return await resource.track(async () => {
        const url = new URL(authenticatedUrl)
        assert(url.protocol === 'http:' && url.hostname === '127.0.0.1' && url.pathname === '/',
          'the Web Account URL is not the current loopback Host index')
        const ownedPage = await openPage()
        let response
        try {
          response = await ownedPage.goto(url.href, { waitUntil: 'load', timeout: 60_000 })
        } catch {
          throw new Error('the authenticated Host Web index did not load')
        }
        assert(response?.status() === 200, 'the authenticated Host Web index did not load')
        const control = await ownedPage.evaluate(spec => {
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
        const point = control ?? await ownedPage.evaluate(spec => {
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
        await ownedPage.mouse.click(point.x, point.y)
        await ownedPage.getByText('Sign out').first().waitFor({ timeout: 30_000 })
        return { signedOutVisible: true }
      })
    },
    observation() {
      const browserFacts = resource.observation()
      return {
        ...browserFacts,
        ...facts,
        browserForcedClose: browserFacts.browserForcedClose === true,
        closeConfirmationSettled: browserFacts.closeConfirmationSettled ?? null,
        platform: platform.observation(),
      }
    },
    async close({ abnormal = false } = {}) {
      platform.interruptHeldAuthorize()
      await resource.close({ abnormal })
      publish()
    },
  }
}
