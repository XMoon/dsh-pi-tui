/**
 * The Web consumer of the ONE Supervisor-owned Browser resource.
 *
 * This module owns the fixed business actions the Web Browser tests need: the
 * official authenticated index, real composer/sidebar/card gestures and safe
 * observable facts. It never accepts a URL, token, selector, arbitrary path or
 * raw Playwright object from the Worker. The Host launch material is resolved
 * by the Supervisor's `hostAccess()` callback and stays in this process.
 *
 * DOM operations follow the product's own Browser qualification patterns; the
 * retired detached-coordination, screenshot and command-loop mechanisms of the
 * former standalone Browser driver are deliberately not part of this owner.
 *
 * @module support/split-process-web-browser
 */

import { createHash } from 'node:crypto'
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { basename, join, relative, sep } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { parseRemoteStreamClientMessage, parseRemoteStreamServerMessage } from '@deepseek-ai/dsh-api-gateway/stream-protocol'

function assert(condition, message) {
  if (!condition) throw new Error(message)
}

const SHELL_TIMEOUT_MS = 120_000
const CONVERSATION_TIMEOUT_MS = 240_000

/** A bounded safe string: no control characters except none (labels/markers). */
function safeText(value, label, maxLength = 400) {
  assert(typeof value === 'string' && value !== '' && value.length <= maxLength,
    `${label}: expected a non-empty bounded string`)
  assert(!/[\u0000-\u001f\u007f]/u.test(value), `${label}: control characters are not allowed`)
  return value
}

/** Wait for a real Browser condition; the caller supplies the bound. */
async function waitForCondition(predicate, label, timeoutMs, intervalMs = 150) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const value = await predicate()
    if (value) return value
    if (Date.now() >= deadline) throw new Error(`${label}: the Browser condition was not observed within ${String(timeoutMs)}ms`)
    await sleep(intervalMs)
  }
}

/** The official Web shell's "New session" control (icon and text variants). */
async function controlCentre(page, match) {
  return await page.evaluate(spec => {
    const candidates = [...document.querySelectorAll('button')].filter(node => {
      const label = (node.getAttribute('aria-label') ?? '').trim()
      const text = (node.textContent ?? '').replace(/\s+/gu, ' ').trim()
      return (spec.aria !== undefined && label === spec.aria) || (spec.text !== undefined && text === spec.text)
    })
    for (const node of candidates) {
      const rect = node.getBoundingClientRect()
      if (rect.width > 0 && rect.height >= 20) return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 }
    }
    return null
  }, match)
}

async function waitControl(page, match, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await controlCentre(page, match) !== null) return
    await page.waitForTimeout(200)
  }
  throw new Error(`the Browser never painted ${label}`)
}

async function clickCentre(page, point) {
  await page.mouse.move(point.x, point.y)
  await page.mouse.down()
  await page.mouse.up()
}

/** Wait until the official shell resolved a workspace and painted its composer. */
async function waitShell(page, timeoutMs = SHELL_TIMEOUT_MS) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const ready = await page.evaluate(() => {
      const boxes = [...document.querySelectorAll('[role=textbox]')]
      const composer = boxes.at(-1)
      if (composer === undefined) return false
      const rect = composer.getBoundingClientRect()
      if (rect.width <= 0 || rect.height <= 0) return false
      const body = document.body.innerText ?? ''
      return !/Choose a workspace to start|Unable to create default workspace/u.test(body)
    })
    if (ready) return
    await page.waitForTimeout(200)
  }
  throw new Error('the Browser never painted the official Web composer')
}

/** The conversation region holding one unique marker (never the sidebar/draft). */
async function conversationRegion(page, marker) {
  return await page.evaluate(text => {
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT)
    let node = walker.nextNode()
    while (node !== null) {
      const composerOwned = node.parentElement?.closest('textarea, input, [role=textbox], [contenteditable="true"]') ?? null
      if (composerOwned !== null) {
        node = walker.nextNode()
        continue
      }
      if ((node.textContent ?? '').includes(text)) {
        let element = node.parentElement
        while (element !== null && element !== document.body) {
          const style = getComputedStyle(element)
          const rect = element.getBoundingClientRect()
          if (/(?:auto|scroll)/u.test(style.overflowY) && rect.height > 200) {
            return { text: (element.innerText ?? '').replace(/\s+/gu, ' ').slice(0, 4000), height: rect.height }
          }
          element = element.parentElement
        }
        return null
      }
      node = walker.nextNode()
    }
    return null
  }, marker)
}

async function waitConversation(page, marker, required, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs
  let last
  while (Date.now() < deadline) {
    const region = await conversationRegion(page, marker)
    last = region?.text
    if (region !== null && required.every(text => region.text.includes(text))) return region.text
    await page.waitForTimeout(250)
  }
  throw new Error(`${label}: the conversation never contained ${JSON.stringify(required)} (last ${JSON.stringify((last ?? '').slice(0, 500))})`)
}

async function conversationCount(page, marker, needle) {
  const region = await conversationRegion(page, marker)
  if (region === null) return 0
  return region.text.split(needle).length - 1
}

/** Open one Session through the official sidebar row (a real click). */
async function openSettingsModal(current) {
  const panel = current.locator('[data-shortcut-modal="settings"]').last()
  await current.keyboard.press(process.platform === 'darwin' ? 'Meta+,' : 'Control+,')
  try {
    await panel.waitFor({ state: 'visible', timeout: 5_000 })
    return panel
  } catch {
    // The shell may expose only the launcher button on this build.
  }
  const accountMenu = current.getByRole('button', { name: 'Account menu', exact: true, includeHidden: true })
  await accountMenu.waitFor({ state: 'attached', timeout: 30_000 })
  if (!(await accountMenu.isVisible())) {
    const openSidebar = current.getByRole('button', { name: 'Open sidebar', exact: true })
    if (await openSidebar.count() > 0) await openSidebar.click()
  }
  await accountMenu.click()
  await current.getByRole('menuitem', { name: /settings|设置/iu }).last().click()
  await panel.waitFor({ state: 'visible', timeout: 10_000 })
  return panel
}

async function openSession(page, sessionId, timeoutMs = 120_000) {
  const row = page.locator(`[data-row-key="session:${sessionId}"]`).first()
  await row.waitFor({ state: 'visible', timeout: timeoutMs })
  await row.click()
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const selected = await page.evaluate(id => document.querySelector(`[data-row-key="session:${id}"]`)?.getAttribute('aria-selected') === 'true', sessionId)
    if (selected) return
    await page.waitForTimeout(150)
  }
  throw new Error('the clicked Session never became the Browser current Session')
}

/** Capture the Host `session/create` answer of the NEXT New-session click. */
function captureNextSessionCreate(page, timeoutMs = 120_000) {
  let resolveBody
  const body = new Promise(resolve => { resolveBody = resolve })
  const listener = response => {
    if (new URL(response.url()).pathname !== '/api/session/create') return
    if (response.request().method() !== 'POST') return
    page.off('response', listener)
    let requestBody
    try {
      requestBody = JSON.parse(response.request().postData() ?? '{}')
    } catch {
      requestBody = undefined
    }
    response.json().then(json => resolveBody({ body: json, requestBody }), () => resolveBody(undefined))
  }
  page.on('response', listener)
  return {
    body,
    settle: async () => {
      const timer = sleep(timeoutMs).then(() => undefined)
      return Promise.race([body, timer])
    },
  }
}

async function clickNewSession(page) {
  const point = await controlCentre(page, { aria: 'New session' }) ?? await controlCentre(page, { text: 'New Session' })
  if (point === null) throw new Error('the shell has no usable New-session control')
  await clickCentre(page, point)
}

async function newSession(page) {
  const capture = captureNextSessionCreate(page)
  await clickNewSession(page)
  const created = await capture.settle()
  const sessionId = created?.body?.result?.value?.sessionId
  if (typeof sessionId !== 'string' || sessionId === '') throw new Error('the Web UI created no Host Session')
  return sessionId
}

async function clickSend(page) {
  const point = await controlCentre(page, { aria: 'Send message' })
    ?? await controlCentre(page, { text: 'Send message' })
    ?? await controlCentre(page, { aria: 'Send' })
  if (point === null) throw new Error('the composer has no usable Send control')
  await clickCentre(page, point)
}

/** Create one Session inside the exact Host-issued Workspace row. */
async function newSessionInWorkspace(page, workspaceId, timeoutMs = 60_000) {
  const id = safeText(workspaceId, 'workspaceId', 200)
  const rowKey = `workspace:${id}`
  let row = null
  const rowDeadline = Date.now() + timeoutMs
  while (row === null && Date.now() < rowDeadline) {
    row = await page.evaluate(key => {
      const node = document.querySelector(`[data-row-key="${key}"]`)
      if (node === null) return null
      node.scrollIntoView({ block: 'center' })
      const rect = node.getBoundingClientRect()
      if (rect.width <= 0 || rect.height <= 0) return null
      return { center: { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 }, label: (node.innerText ?? '').split('\n')[0].replace(/\s+/gu, ' ').trim() }
    }, rowKey)
    if (row === null) await page.waitForTimeout(250)
  }
  if (row === null) throw new Error(`the Web sidebar never painted the workspace row ${rowKey}`)
  assert(row.label !== '', `the Web workspace row ${rowKey} has no label`)
  await page.mouse.move(row.center.x, row.center.y)
  await page.waitForTimeout(300)
  const capture = captureNextSessionCreate(page)
  const action = page.getByRole('button', { name: `New session in ${row.label}`, exact: true }).last()
  await action.waitFor({ state: 'visible', timeout: 30_000 })
  await action.click()
  const created = await capture.settle()
  const sessionId = created?.body?.result?.value?.sessionId
  if (typeof sessionId !== 'string' || sessionId === '') {
    throw new Error(`the ${rowKey} New-session action created no Host Session`)
  }
  const requestedWorkspaceId = created?.requestBody?.payload?.args?.request?.workspaceId
  assert(requestedWorkspaceId === id,
    `the Session create request used ${JSON.stringify(requestedWorkspaceId)} instead of ${id}`)
  return { sessionId, requestedWorkspaceId: id }
}

/** Submit one prompt through the real composer and Send control. */
async function sendPrompt(page, text) {
  const composer = page.locator('[role=textbox]').last()
  await composer.click()
  await composer.fill(text)
  await waitControl(page, { aria: 'Send message' }, 30_000, 'the Send-message control')
  const promptRequest = page.waitForRequest(
    candidate => new URL(candidate.url()).pathname === '/api/session/prompt' && candidate.method() === 'POST',
    { timeout: 30_000 },
  )
  await clickSend(page)
  try {
    await promptRequest
  } catch {
    throw new Error('the Send gesture produced no POST /api/session/prompt request')
  }
  return true
}

async function composerUploading(page) {
  return await page.evaluate(() => /Uploading/u.test(document.body.innerText ?? ''))
}

/** The official question card (one pending question batch). */
async function questionCard(page) {
  return await page.evaluate(() => {
    const node = [...document.querySelectorAll('[data-question-key]')].at(-1)
    if (node === undefined) return null
    const buttons = [...node.querySelectorAll('button')]
    const options = buttons
      .filter(button => button.getAttribute('role') === 'radio' || button.getAttribute('role') === 'checkbox')
      .map(button => ({ label: button.getAttribute('aria-label') ?? '', checked: button.getAttribute('aria-checked') === 'true', disabled: button.disabled }))
    const submit = buttons.find(button => (button.textContent ?? '').trim() === 'Submit')
    return {
      key: node.getAttribute('data-question-key'),
      text: (node.innerText ?? '').replace(/\s+/gu, ' '),
      options,
      submit: submit === undefined ? null : { disabled: submit.disabled },
      answered: /Answered|Work continued/u.test(node.innerText ?? ''),
    }
  })
}

async function waitQuestionCard(page, timeoutMs = 120_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const card = await questionCard(page)
    if (card !== null) return card
    await page.waitForTimeout(200)
  }
  throw new Error('the Browser never painted the official question card')
}

async function waitQuestionSettled(page, key, timeoutMs = 120_000) {
  const deadline = Date.now() + timeoutMs
  let last = null
  while (Date.now() < deadline) {
    last = await questionCard(page)
    if (last === null) return null
    // Only the observed card's removal or terminal presentation is evidence;
    // a different card is not this card's settlement.
    if (last.key !== key) {
      throw new Error(`the observed question card was replaced by another card (${String(last.key)})`)
    }
    const answerable = (last.submit !== null && last.submit.disabled === false)
      || last.options.some(option => option.disabled === false)
    // A disabled Submit with still-enabled choices is a pending, answerable
    // card, not a settled one. Require the real terminal presentation with no
    // remaining answerable control.
    if (!answerable && last.answered === true) return last
    await page.waitForTimeout(200)
  }
  throw new Error(`the official question card never settled (last ${JSON.stringify(last)})`)
}

/** The official approval card. */
async function approvalCard(page) {
  return await page.evaluate(() => {
    const node = [...document.querySelectorAll('[data-approval-key]')].at(-1)
    if (node === undefined) return null
    const buttons = [...node.querySelectorAll('button')]
      .map(button => ({ text: (button.textContent ?? '').trim(), disabled: button.disabled }))
    return {
      key: node.getAttribute('data-approval-key'),
      text: (node.innerText ?? '').replace(/\s+/gu, ' '),
      buttons,
      busy: node.getAttribute('aria-busy') === 'true',
    }
  })
}

async function waitApprovalCard(page, timeoutMs = 120_000) {
  const deadline = Date.now() + timeoutMs
  let last = null
  while (Date.now() < deadline) {
    const card = await approvalCard(page)
    if (card !== null) return card
    last = card
    await page.waitForTimeout(200)
  }
  throw new Error(`the Browser never painted the official approval card (last ${JSON.stringify(last)})`)
}

async function waitApprovalSettled(page, key, timeoutMs = 120_000) {
  const deadline = Date.now() + timeoutMs
  let last = null
  while (Date.now() < deadline) {
    last = await approvalCard(page)
    if (last === null) return null
    if (last.key !== key) {
      throw new Error(`the observed approval card was replaced by another card (${String(last.key)})`)
    }
    const answerable = last.buttons.some(button => button.disabled === false)
    const terminal = /\b(approved|allowed|denied|rejected|settled|declined)\b/iu.test(last.text)
    // Temporarily disabled buttons are not a terminal card. Require the
    // resolved presentation for this exact approval with no answerable control.
    if (!answerable && last.busy !== true && terminal) return last
    await page.waitForTimeout(200)
  }
  throw new Error(`the official approval card never settled (last ${JSON.stringify(last)})`)
}

async function clickTextButton(page, text, timeoutMs = 30_000) {
  const locator = page.getByRole('button', { name: text, exact: true }).last()
  await locator.waitFor({ state: 'visible', timeout: timeoutMs })
  await locator.click()
}

async function clickQuestionOption(page, label, timeoutMs = 30_000) {
  const locator = page.getByRole('radio', { name: label, exact: true }).last()
  await locator.waitFor({ state: 'visible', timeout: timeoutMs })
  await locator.click()
}

/** A bounded "find one visible control" probe. */
async function findControlMatching(page, pattern, timeoutMs = 3_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const point = await page.evaluate(source => {
      const re = new RegExp(source, 'iu')
      for (const node of document.querySelectorAll('button,[role=button]')) {
        const label = `${node.getAttribute('aria-label') ?? ''} ${node.textContent ?? ''}`.replace(/\s+/gu, ' ').trim()
        if (!re.test(label)) continue
        const rect = node.getBoundingClientRect()
        if (rect.width > 0 && rect.height >= 20) return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 }
      }
      return null
    }, pattern.source)
    if (point !== null) return point
    await page.waitForTimeout(150)
  }
  return null
}

async function findControl(page, match, timeoutMs = 3_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const point = await controlCentre(page, match)
    if (point !== null) return point
    await page.waitForTimeout(150)
  }
  return null
}

/** A fixed navigation failure class: the SDK error may embed the token URL. */
function safeNavigationFailure(error) {
  const name = error instanceof Error && /^[A-Za-z][A-Za-z0-9]*$/u.test(error.name) ? error.name : 'Error'
  return `WEB_NAVIGATION_FAILED:${name}`
}

/** Classify one console/request failure without retaining its text or URL. */
function networkFailureCategory(text) {
  if (/ERR_CONNECTION|ERR_INCOMPLETE|ERR_NAME|ERR_NETWORK|ECONNREFUSED|net::/iu.test(text)) return 'network'
  if (/WebSocket|socket|remote\.mux/iu.test(text)) return 'websocket'
  if (/failed to fetch|fetch|request/iu.test(text)) return 'fetch'
  return 'other'
}

/** Observe the real browser HMR stream and classified network/console failures. */
function observePage(page, facts) {
  page.on('websocket', socket => {
    if (new URL(socket.url()).pathname !== '/api/remote.mux') return
    let followId
    socket.on('framesent', ({ payload }) => {
      try {
        const frame = parseRemoteStreamClientMessage(String(payload))
        if (frame.type === 'open' && frame.endpoint === 'pluginEvents/follow') followId = frame.streamId
      } catch { /* Other protocol frames are not graph evidence. */ }
    })
    socket.on('framereceived', ({ payload }) => {
      try {
        const frame = parseRemoteStreamServerMessage(String(payload))
        if (followId === undefined || frame.streamId !== followId || frame.type !== 'item') return
        const value = frame.value
        if (value?.type === 'baseline' && typeof value.graph?.rev === 'string') {
          facts.pluginEventsBaseline = { type: value.type, rev: value.graph.rev }
        }
      } catch { /* Never retain raw transport payloads. */ }
    })
  })
  page.on('console', message => {
    if (message.type() !== 'error' || facts.consoleErrors.length >= 30) return
    facts.consoleErrors.push(networkFailureCategory(message.text()))
  })
  page.on('requestfailed', request => {
    if (facts.failedRequests.length >= 40) return
    facts.failedRequests.push({
      method: request.method(),
      category: networkFailureCategory(String(request.failure()?.errorText ?? 'failed')),
    })
  })
  page.on('response', response => {
    let path = ''
    try { path = new URL(response.url()).pathname } catch { return }
    if (!(path.startsWith('/api') || path.startsWith('/plugins') || path.endsWith('.js'))) return
    if (response.status() >= 400 && facts.failedRequests.length < 40) {
      facts.failedRequests.push({ method: response.request().method(), category: 'http', status: response.status() })
    }
  })
}

/** One raw HTTP status with explicit headers (Node http, no Browser API). */
function httpStatus(url, headers, method = 'GET', body) {
  return new Promise(resolve => {
    const request = httpRequest(url, { method, headers, timeout: 10_000 }, response => {
      response.destroy()
      resolve(response.statusCode ?? 0)
    })
    request.on('timeout', () => { request.destroy(); resolve('timeout') })
    request.on('error', error => resolve(`refused:${error?.code ?? error?.name ?? 'error'}`))
    if (body !== undefined) request.write(body)
    request.end()
  })
}

/** Read the actual official Connection RPC on the authenticated Browser page. */
async function readAuthenticatedPluginInventory(page) {
  const inventory = await page.evaluate(async () => {
    const rpcId = globalThis.crypto.randomUUID()
    const method = 'pluginInventory/list'
    const response = await fetch('/api/pluginInventory/list', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'client-request', rpcId, method, payload: { args: {} } }),
    })
    if (!response.ok) return { status: response.status }
    const payload = await response.json()
    if (payload?.type !== 'server-response' || payload.rpcId !== rpcId || payload.result?.ok !== true) {
      return { status: response.status, ok: false }
    }
    return { status: response.status, ok: true, entries: payload.result.value.entries.map(entry => ({
      moduleName: entry.moduleName, enabled: entry.enabled, fiberPhase: entry.fiberPhase,
    })) }
  })
  assert(inventory.ok === true && Array.isArray(inventory.entries),
    `the authenticated Browser inventory RPC failed (HTTP ${inventory.status})`)
  return inventory
}

export function createWebBrowser({ browser, hostAccess, runRoot, onCheckpoint } = {}) {
  assert(browser !== undefined, 'the Web Browser facade requires the shared Browser resource')
  assert(typeof hostAccess === 'function', 'the Web Browser facade requires the Supervisor Host access source')
  const facts = {
    pageOpened: false,
    pluginEventsBaseline: null,
    contextCount: 0,
    indexStatus: null,
    shellReady: false,
    currentSessionId: null,
    hostShellRuns: 0,
    offlineObserved: false,
    consoleErrors: [],
    failedRequests: [],
  }
  let context
  let page
  let bound
  let closePromise

  const publish = (point = 'web-browser-state', detail) => onCheckpoint?.(point, {
    workerPid: process.pid,
    ...facts,
    ...(detail ?? {}),
  })

  function currentPage() {
    assert(page !== undefined && !page.isClosed(), 'the Web Browser page is not open')
    return page
  }

  async function openContext() {
    await closePageAndContext()
    context = await browser.newContext({ viewport: { width: 1400, height: 900 } })
    facts.contextCount += 1
    page = await browser.newPage(context)
    facts.pluginEventsBaseline = null
    observePage(page, facts)
    facts.pageOpened = true
    return page
  }

  async function closePageAndContext() {
    const ownedPage = page
    const ownedContext = context
    let pageError
    let contextError
    if (ownedPage !== undefined) {
      try {
        await browser.closePage(ownedPage)
      } catch (error) {
        pageError = error
      }
    }
    if (ownedContext !== undefined) {
      try {
        await browser.closeContext(ownedContext)
      } catch (error) {
        contextError = error
      }
    }
    page = undefined
    context = undefined
    facts.pageOpened = false
    if (contextError !== undefined) {
      // A failed context close does not cover its pages; keep both obligations.
      throw pageError === undefined
        ? contextError
        : new AggregateError([pageError, contextError], 'the Web Browser page and context close both failed')
    }
    if (ownedContext === undefined && pageError !== undefined) throw pageError
  }

  /**
   * Resolve the ONE current Host access record. The Supervisor re-reads its own
   * scope and refuses a launch record whose origin is not the active host.
   */
  function hostBinding() {
    const access = hostAccess()
    assert(typeof access === 'object' && access !== null, 'the Supervisor returned no Host access record')
    assert(typeof access.hostId === 'string' && access.hostId !== '', 'the Host access record has no identity')
    assert(typeof access.origin === 'string' && /^http:\/\/127\.0\.0\.1:\d+$/u.test(access.origin),
      'the Host access record has no loopback origin')
    assert(typeof access.launchUrl === 'string' && access.launchUrl !== '', 'the Host access record has no launch material')
    const launch = new URL(access.launchUrl)
    assert(launch.origin === access.origin && launch.pathname === '/', 'the Host launch material is not its own index')
    assert([...launch.searchParams.keys()].length === 1 && launch.searchParams.getAll('token').length === 1,
      'the Host launch material does not carry exactly one token')
    return access
  }

  async function login(fresh) {
    const access = hostBinding()
    if (!fresh && page !== undefined && !page.isClosed() && bound?.hostId === access.hostId) {
      return loginFacts(access)
    }
    bound = access
    facts.indexStatus = null
    facts.shellReady = false
    facts.currentSessionId = null
    await openContext()
    let response
    try {
      response = await page.goto(access.launchUrl, { waitUntil: 'load', timeout: 120_000 })
    } catch (error) {
      throw new Error(`the authenticated Web navigation failed (${safeNavigationFailure(error)})`)
    }
    facts.indexStatus = response?.status() ?? null
    assert(facts.indexStatus === 200, 'the authenticated Web index did not load')
    await waitShell(page)
    await waitForCondition(() => facts.pluginEventsBaseline, 'official pluginEvents/follow baseline', 30_000)
    facts.shellReady = true
    publish('web-browser-login')
    return loginFacts(access)
  }

  function loginFacts(access) {
    return {
      hostId: access.hostId,
      indexStatus: facts.indexStatus,
      shellReady: facts.shellReady,
      pageOpened: facts.pageOpened,
      pluginEventsBaseline: facts.pluginEventsBaseline,
    }
  }

  const actions = {
    async login() {
      return await login(false)
    },
    async 'login-fresh'() {
      bound = undefined
      return await login(true)
    },
    async reload() {
      assert(facts.shellReady, 'the Web shell is not ready to reload')
      let response
      try {
        response = await currentPage().reload({ waitUntil: 'load', timeout: 120_000 })
      } catch (error) {
        throw new Error(`the authenticated Web reload failed (${safeNavigationFailure(error)})`)
      }
      facts.indexStatus = response?.status() ?? null
      await waitShell(currentPage())
      facts.shellReady = true
      publish('web-browser-reload')
      return { indexStatus: facts.indexStatus, shellReady: true }
    },
    async 'new-session'({ workspaceId } = {}) {
      assert(facts.shellReady, 'the Web shell is not ready')
      const sessionId = workspaceId === undefined
        ? await newSession(currentPage())
        : (await newSessionInWorkspace(currentPage(), workspaceId)).sessionId
      facts.currentSessionId = sessionId
      publish('web-browser-new-session')
      return { sessionId }
    },
    async workspaces() {
      return {
        workspaces: await currentPage().evaluate(() => [...document.querySelectorAll('[data-row-key^="workspace:"]')]
          .map(row => ({
            key: row.getAttribute('data-row-key'),
            label: ((row.innerText ?? '').split('\n')[0] ?? '').replace(/\s+/gu, ' ').trim().slice(0, 200),
          }))
          .filter(entry => entry.label !== '')),
      }
    },
    async 'open-session'({ sessionId } = {}) {
      const id = safeText(sessionId, 'sessionId', 200)
      await openSession(currentPage(), id)
      facts.currentSessionId = id
      return { sessionId: id, selected: true }
    },
    async 'send-prompt'({ text } = {}) {
      const prompt = safeText(text, 'prompt', 4_000)
      const sent = await sendPrompt(currentPage(), prompt)
      return { sent }
    },
    async conversation({ marker, required, minCount } = {}) {
      const text = safeText(marker, 'conversation marker', 400)
      const wanted = Array.isArray(required) ? required.map(item => safeText(item, 'required text', 400)) : []
      if (typeof minCount === 'number' && minCount > 0) {
        const deadline = Date.now() + CONVERSATION_TIMEOUT_MS
        let observed = 0
        while (Date.now() < deadline) {
          observed = await conversationCount(currentPage(), text, wanted[0] ?? text)
          if (observed >= minCount) return { found: true, count: observed }
          await currentPage().waitForTimeout(250)
        }
        return { found: false, count: observed }
      }
      try {
        await waitConversation(currentPage(), text, wanted, CONVERSATION_TIMEOUT_MS, 'the Web conversation')
        return { found: true, count: await conversationCount(currentPage(), text, wanted[0] ?? text) }
      } catch {
        return { found: false, count: 0 }
      }
    },
    async 'question-read'() {
      const card = await waitQuestionCard(currentPage())
      return { callId: card.key, options: card.options, submitDisabled: card.submit?.disabled ?? null, answered: card.answered }
    },
    async 'question-settled'({ callId } = {}) {
      const key = safeText(callId, 'question card key', 200)
      const card = await waitQuestionSettled(currentPage(), key)
      return { settled: true, card }
    },
    async 'question-answer'({ option } = {}) {
      const label = safeText(option, 'question option', 200)
      const card = await waitQuestionCard(currentPage())
      assert(card.options.some(candidate => candidate.label === label && !candidate.disabled),
        'the requested Question option is not offered by the current card')
      await clickQuestionOption(currentPage(), label)
      await clickTextButton(currentPage(), 'Submit')
      const settled = await waitQuestionSettled(currentPage(), card.key)
      return { selected: label, settled: settled !== null }
    },
    async 'approval-read'() {
      const card = await waitApprovalCard(currentPage())
      return { approvalId: card.key, buttons: card.buttons, busy: card.busy }
    },
    async 'approval-settled'({ approvalId } = {}) {
      const key = safeText(approvalId, 'approval card key', 200)
      const card = await waitApprovalSettled(currentPage(), key)
      return { settled: true, card }
    },
    async 'approval-answer'({ button } = {}) {
      const label = safeText(button, 'approval button', 200)
      const card = await waitApprovalCard(currentPage())
      assert(card.buttons.some(candidate => candidate.text === label && !candidate.disabled),
        'the requested Approval button is not offered by the current card')
      await clickTextButton(currentPage(), label)
      // A settled Approval may retain a disabled review card OR be removed;
      // waitApprovalSettled only returns on one of those two real outcomes.
      const settled = await waitApprovalSettled(currentPage(), card.key)
      return { button: label, settled: true, card: settled }
    },
    async 'plugin-inventory'() {
      const current = currentPage()
      await current.getByRole('button', { name: 'Plugins', exact: true }).click({ timeout: 10_000 })
      await current.locator('[data-plugin-panel][aria-busy="false"] [data-plugin-group]').first()
        .waitFor({ state: 'visible', timeout: 30_000 })
      const inventory = await readAuthenticatedPluginInventory(current)
      const entries = inventory.entries
      const connection = entries.find(entry =>
        entry?.moduleName === '@deepseek-ai/dsh-client-connection' && entry.enabled === true)
      return {
        entries: entries.length,
        connectionEnabled: connection !== undefined,
        connectionPhase: connection?.fiberPhase ?? null,
      }
    },
    async 'message-feedback'() {
      const current = currentPage()
      const like = current.getByRole('button', { name: 'Good response', exact: true }).last()
      await like.waitFor({ state: 'visible', timeout: 60_000 })
      await like.click()
      await current.getByText('Submit feedback', { exact: true }).last().waitFor({ state: 'visible', timeout: 30_000 })
      await current.getByRole('button', { name: 'Task result', exact: true }).last().click()
      await current.locator('button').filter({ hasText: /^submit$/iu }).last().click()
      const deadline = Date.now() + 60_000
      while (Date.now() < deadline) {
        const body = await current.evaluate(() => document.body.innerText ?? '')
        if (body.includes('Thanks for your feedback') || !body.includes('Submit feedback')) {
          return { submitted: true }
        }
        await current.waitForTimeout(150)
      }
      return { submitted: false }
    },
    async reference({ sessionId, candidateSessionId, marker } = {}) {
      const current = currentPage()
      const target = safeText(sessionId, 'reference sessionId', 200)
      const candidateId = safeText(candidateSessionId, 'reference candidateSessionId', 200)
      const text = safeText(marker, 'reference marker', 400)
      await openSession(current, target)
      const candidates = current.waitForResponse(response =>
        new URL(response.url()).pathname === '/api/sessionReferenceResolver/candidates'
        && response.request().method() === 'POST'
        && response.status() === 200, { timeout: 60_000 }).catch(() => undefined)
      const composer = current.locator('[role=textbox]').last()
      await composer.click()
      await composer.type('@')
      const response = await candidates
      if (response === undefined) return { candidatesObserved: false, inserted: false, candidateSessionId: candidateId, target }
      const payload = await response.json().catch(() => undefined)
      const value = payload?.result?.value ?? payload?.result ?? payload?.value
      const list = Array.isArray(value) ? value : []
      const candidate = list.find(entry => entry?.sessionId === candidateId)
      if (candidate === undefined) {
        return { candidatesObserved: true, inserted: false, candidateSessionId: candidateId, target }
      }
      const label = candidate.displayTitle ?? candidate.label ?? candidate.mention ?? candidateId
      const option = current.getByRole('option').filter({ hasText: label }).first()
      await option.waitFor({ state: 'visible', timeout: 30_000 })
      await option.click()
      const deadline = Date.now() + 10_000
      let draft = ''
      while (Date.now() < deadline) {
        draft = (await composer.innerText()).replace(/\s+/gu, ' ').trim()
        if (draft.includes(candidate.mention) || draft.includes(label)) break
        await current.waitForTimeout(100)
      }
      const inserted = draft.includes(candidate.mention) || draft.includes(label)
      if (inserted) {
        await composer.click()
        await composer.type(` ${text}`)
        const promptRequest = current.waitForRequest(candidate =>
          new URL(candidate.url()).pathname === '/api/session/prompt' && candidate.method() === 'POST',
        { timeout: 30_000 })
        await clickSend(current)
        await promptRequest
      }
      return {
        candidatesObserved: true,
        inserted,
        candidateSessionId: candidateId,
        target,
        mention: candidate.mention ?? null,
        label: candidate.displayTitle ?? candidate.label ?? null,
      }
    },
    async welcome({ theme, acknowledge } = {}) {
      const current = currentPage()
      const themeLabel = theme === undefined ? undefined : safeText(theme, 'theme', 20)
      assert(themeLabel === undefined || themeLabel === 'dark' || themeLabel === 'light',
        'the Welcome theme must be dark or light')
      const dialog = current.locator('[role=dialog]').last()
      await dialog.waitFor({ state: 'visible', timeout: 60_000 })
      if (themeLabel !== undefined) {
        const themeButton = dialog.getByRole('button', { name: new RegExp(`^${themeLabel}$`, 'iu') }).first()
        if (await themeButton.count() > 0) await themeButton.click()
      }
      let acknowledged = false
      if (acknowledge === true) {
        const continueButton = dialog.getByRole('button', { name: /continue|get started|start|done/iu }).last()
        if (await continueButton.count() > 0) {
          await continueButton.click()
          acknowledged = true
        }
      }
      await current.getByRole('dialog').last().waitFor({ state: 'hidden', timeout: 30_000 }).catch(() => {})
      const later = current.getByRole('button', { name: 'Configure later', exact: true }).last()
      if (await later.isVisible().catch(() => false)) {
        await later.click()
        await later.waitFor({ state: 'hidden', timeout: 10_000 }).catch(() => {})
      }
      return { acknowledged, theme: themeLabel ?? null }
    },
    async 'appearance-theme'({ theme } = {}) {
      const current = currentPage()
      const label = safeText(theme, 'theme', 20)
      assert(label === 'dark' || label === 'light', 'the Appearance theme must be dark or light')
      const panel = await openSettingsModal(current)
      const choice = panel.getByRole('button', { name: new RegExp(`^${label}$`, 'iu') }).last()
      await choice.waitFor({ state: 'visible', timeout: 30_000 })
      await choice.click()
      const deadline = Date.now() + 30_000
      while (Date.now() < deadline) {
        if ((await choice.getAttribute('aria-pressed')) === 'true') return { theme: label, painted: true }
        await current.waitForTimeout(150)
      }
      return { theme: label, painted: false }
    },
    async 'theme-read'() {
      const current = currentPage()
      await openSettingsModal(current)
      const buttons = await current.evaluate(() => [...document.querySelectorAll('button')]
        .filter(button => /^(dark|light)$/iu.test((button.textContent ?? '').trim()))
        .map(button => ({
          label: (button.textContent ?? '').trim().toLowerCase(),
          pressed: button.getAttribute('aria-pressed'),
        })))
      const selected = buttons.find(button => button.pressed === 'true')
      return { buttons, selected: selected?.label ?? null }
    },
    async upload({ file, marker } = {}) {
      const current = currentPage()
      const fileName = safeText(file, 'upload file name', 120)
      const prompt = safeText(marker, 'upload marker', 400)
      assert(basename(fileName) === fileName, 'WEB_BROWSER_ACTION: the upload file must be a basename')
      assert(runRoot !== undefined && runRoot !== '', 'the Web Browser facade has no owned upload root')
      const path = join(runRoot, fileName)
      const relativePath = relative(runRoot, path)
      assert(relativePath !== '' && relativePath !== '..' && !relativePath.startsWith(`..${sep}`),
        'WEB_BROWSER_ACTION: the upload file escapes the owned root')
      writeFileSync(path, `browser-local-${prompt}\n`, { mode: 0o600 })
      chmodSync(path, 0o600)
      const input = current.locator('input[type=file]').last()
      const uploadResponse = current.waitForResponse(
        candidate => new URL(candidate.url()).pathname === '/api/session/uploadFileBinary'
          && candidate.request().method() === 'POST',
        { timeout: 120_000 },
      )
      await input.setInputFiles(path, { timeout: 20_000 })
      const uploaded = await uploadResponse
      assert(uploaded.status() === 200, 'the browser-local upload did not answer HTTP 200')
      const deadline = Date.now() + 120_000
      while (await composerUploading(current)) {
        if (Date.now() > deadline) throw new Error('the composer stayed in the Uploading state')
        await current.waitForTimeout(250)
      }
      const painted = await current.evaluate(name => (document.body.innerText ?? '').includes(name), fileName)
      return { painted, fileName }
    },
    async 'workspace-shell'({ marker } = {}) {
      const current = currentPage()
      const token = safeText(marker, 'shell marker', 200)
      const openSidebar = await findControlMatching(current, /open right sidebar/iu, 2_000)
      if (openSidebar !== null) {
        await clickCentre(current, openSidebar)
        await current.waitForTimeout(500)
      }
      let terminal = await findControlMatching(current, /new terminal/iu, 2_000)
      if (terminal === null) {
        const newTab = await findControlMatching(current, /new tab/iu, 2_000)
        if (newTab !== null) {
          await clickCentre(current, newTab)
          await current.waitForTimeout(500)
          terminal = await findControlMatching(current, /new terminal/iu, 3_000)
        }
      }
      if (terminal === null) throw new Error('the official Web shell exposed no New terminal control')
      await clickCentre(current, terminal)
      await current.locator('.xterm').last().waitFor({ state: 'visible', timeout: 30_000 })
      const textarea = current.locator('.xterm-helper-textarea').last()
      await textarea.click({ timeout: 10_000 })
      await current.keyboard.type('pwd > host-shell-pwd.txt\r')
      await current.waitForTimeout(1_000)
      const shellToken = token.replaceAll("'", `'\\''`)
      await current.keyboard.type(`printf '%s' '${shellToken}' > host-shell-marker.txt\r`)
      await current.waitForTimeout(1_000)
      facts.hostShellRuns += 1
      return { marker: token, typed: true }
    },
    async 'changed-files'({ sessionId } = {}) {
      const current = currentPage()
      const id = safeText(sessionId, 'changed-files sessionId', 200)
      await openSession(current, id)
      // The official Changed Files card is part of the ui-deliverables surface.
      const card = await findControlMatching(current, /changed files|changes/i, 30_000)
      if (card === null) return { cardVisible: false, paths: [], cardPaths: [], region: null }
      await clickCentre(current, card)
      const deadline = Date.now() + 60_000
      while (Date.now() < deadline) {
        const body = await current.evaluate(() => document.body.innerText ?? '')
        if (/Changed Files|Diff|changed\.txt|changed2\.txt/u.test(body)) {
          const paths = [...new Set([...body.matchAll(/\b(changed2?\.txt)\b/gu)].map(match => match[1]))]
          const regions = await current.evaluate(() => [...document.querySelectorAll('section,[role=dialog],[role=region],aside,article')]
            .filter(element => {
              const text = element.innerText ?? ''
              return /Review\s*·\s*turn|Choose the file to review|changed files/iu.test(`${element.getAttribute('aria-label') ?? ''} ${text}`)
            })
            .slice(0, 12)
            .map(element => ({
              tag: element.tagName,
              label: element.getAttribute('aria-label'),
              text: (element.innerText ?? '').replace(/\s+/gu, ' ').slice(0, 600),
            })))
          const cardRegion = regions.find(region => /Review\s*·\s*turn|Choose the file to review/iu.test(region.text))
          if (cardRegion === undefined) {
            return { cardVisible: false, paths, cardPaths: [], region: null }
          }
          const cardPaths = [...new Set([...cardRegion.text.matchAll(/\b(changed2?\.txt)\b/gu)].map(match => match[1]))]
          return { cardVisible: true, paths, cardPaths, region: cardRegion.text }
        }
        await current.waitForTimeout(200)
      }
      return { cardVisible: false, paths: [], cardPaths: [], region: null }
    },
    async 'changed-diff'({ sessionId, seq } = {}) {
      const id = safeText(sessionId, 'changed-diff sessionId', 200)
      if (!Number.isSafeInteger(seq) || seq < 0) throw new Error('changed-diff requires a non-negative integer seq')
      return await currentPage().evaluate(async ({ sessionId: target, seq: sequence }) => {
        const params = new URLSearchParams({ sessionId: target, seq: String(sequence) })
        const summaryResponse = await fetch(`/api/changes.summary?${params.toString()}`)
        const summaryStatus = summaryResponse.status
        const summary = summaryStatus === 200 ? await summaryResponse.json() : undefined
        let diffStatus
        let diff
        if (summaryStatus === 200 && Array.isArray(summary?.files) && summary.files.length > 0) {
          const diffParams = new URLSearchParams({ sessionId: target, seq: String(sequence), index: '0' })
          const diffResponse = await fetch(`/api/changes.diff?${diffParams.toString()}`)
          diffStatus = diffResponse.status
          diff = diffStatus === 200 ? await diffResponse.json() : undefined
        }
        return { summaryStatus, summary, diffStatus, diff }
      }, { sessionId: id, seq })
    },
    async 'body-text'() {
      const current = currentPage()
      const text = await current.evaluate(() => document.body.innerText ?? '')
      return { text: text.replace(/\s+/gu, ' ').slice(0, 2000) }
    },
    async offline({ hostId, marks } = {}) {
      const current = currentPage()
      const expectedHost = safeText(hostId, 'offline hostId', 200)
      assert(bound !== undefined && bound.hostId === expectedHost,
        'the offline page is not bound to the requested Host generation')
      const start = marks !== undefined && typeof marks === 'object'
        ? { failed: Number(marks.failed ?? 0), console: Number(marks.console ?? 0) }
        : { failed: 0, console: 0 }
      const deadline = Date.now() + 180_000
      let lastText = ''
      while (Date.now() < deadline) {
        try {
          lastText = ((await current.evaluate(() => document.body.innerText ?? '')).replace(/\s+/gu, ' ')).slice(0, 500)
        } catch {
          lastText = ''
        }
        const failed = facts.failedRequests.slice(start.failed)
          .some(entry => entry.category === 'network' || entry.category === 'websocket'
            || entry.category === 'http')
        const consoleFailure = facts.consoleErrors.slice(start.console)
          .some(category => category === 'network' || category === 'websocket' || category === 'fetch')
        const bodyFailure = /offline|disconnected|reconnect|connection (?:lost|failed)|cannot connect/iu.test(lastText)
        const networkFailure = failed || consoleFailure
        // The UI offline state and the new carrier/network failure must be
        // observed in the SAME bounded window; an early OR return could let a
        // later assertion see only one of them.
        if (bodyFailure && networkFailure) {
          facts.offlineObserved = true
          return { offline: true, observed: true, networkFailure: true }
        }
        await sleep(200)
      }
      return { offline: false, observed: false, networkFailure: false }
    },
    async 'authenticated-api'() {
      const access = hostBinding()
      const cookies = await context.cookies(access.origin)
      assert(cookies.length > 0, 'the authenticated Browser has no cookie for the official API probe')
      const inventory = await readAuthenticatedPluginInventory(currentPage())
      return { status: inventory.status, cookiePresent: true }
    },
    async 'authenticated-local-host'() {
      const current = currentPage()
      const result = await current.evaluate(async () => {
        const response = await fetch('/api/pi-tui.local-host', { method: 'GET', cache: 'no-store' })
        let body
        try { body = await response.json() } catch { body = null }
        return { status: response.status, body }
      })
      return {
        status: result.status,
        instanceId: result.body?.instanceId ?? null,
        origin: result.body?.origin ?? null,
        cookiePresent: true,
      }
    },
    async 'old-auth-probe'() {
      const access = hostBinding()
      if (context === undefined) {
        return { status: null, cookiePresent: false, oldOrigin: null, newOrigin: access.origin }
      }
      const oldPage = context.pages()[0]
      if (oldPage === undefined) {
        return { status: null, cookiePresent: false, oldOrigin: null, newOrigin: access.origin }
      }
      const oldOrigin = new URL(oldPage.url()).origin
      const cookies = await context.cookies(oldOrigin)
      const cookie = cookies.map(item => `${item.name}=${item.value}`).join('; ')
      if (cookie === '') {
        return { status: null, cookiePresent: false, oldOrigin, newOrigin: access.origin }
      }
      const status = await httpStatus(`${access.origin}/api/pi-tui.local-host`, { cookie })
      return { status, cookiePresent: true, oldOrigin, newOrigin: access.origin }
    },
    async 'session-markdown'({ sessionId, marker } = {}) {
      const id = safeText(sessionId, 'sessionId', 200)
      const expected = marker === undefined ? undefined : safeText(marker, 'markdown marker', 400)
      const current = currentPage()
      const result = await current.evaluate(async ({ id: target }) => {
        const response = await fetch(`/api/session.markdown?sessionId=${encodeURIComponent(target)}`, { cache: 'no-store' })
        const text = await response.text()
        return { status: response.status, contentType: response.headers.get('content-type') ?? '', text }
      }, { id })
      return {
        status: result.status,
        contentType: result.contentType,
        bytes: Buffer.byteLength(result.text, 'utf8'),
        sha256: createHash('sha256').update(result.text, 'utf8').digest('hex'),
        markerPresent: expected === undefined ? null : result.text.includes(expected),
      }
    },
    async 'http-negatives'() {
      const access = hostBinding()
      const index = await httpStatus(`${access.origin}/`)
      const api = await httpStatus(`${access.origin}/api`)
      const plugins = await httpStatus(`${access.origin}/plugins/events`)
      const noCookiePost = await httpStatus(`${access.origin}/api`,
        { 'content-type': 'application/json' }, 'POST', '{}')
      const wrongHost = await httpStatus(`${access.origin}/`, { Host: 'wrong-host.example' })
      const wrongOrigin = await httpStatus(`${access.origin}/api`, { Origin: 'http://wrong-origin.example' })
      return { index, api, plugins, noCookiePost, wrongHost, wrongOrigin }
    },
    async 'authenticated-source-negatives'() {
      const access = hostBinding()
      const current = currentPage()
      const cookies = await context.cookies(access.origin)
      const cookie = cookies.map(item => `${item.name}=${item.value}`).join('; ')
      assert(cookie !== '', 'the authenticated Browser has no cookie for the source negatives')
      const wrongHost = await httpStatus(`${access.origin}/`, { Cookie: cookie, Host: 'wrong-host.example' })
      const wrongOrigin = await httpStatus(`${access.origin}/api`, { Cookie: cookie, Origin: 'http://wrong-origin.example' })
      return {
        wrongHostAuthenticated: wrongHost,
        wrongOriginAuthenticated: wrongOrigin,
        cookiePresent: true,
      }
    },
    async 'observation-marks'() {
      return { failed: facts.failedRequests.length, console: facts.consoleErrors.length }
    },
    async observation() {
      // Only bounded, non-credential facts cross the Worker boundary; the raw
      // console/request records stay inside the Supervisor.
      return {
        pageOpened: facts.pageOpened,
        contextCount: facts.contextCount,
        indexStatus: facts.indexStatus,
        shellReady: facts.shellReady,
        currentSessionId: facts.currentSessionId,
        hostShellRuns: facts.hostShellRuns,
        offlineObserved: facts.offlineObserved,
        consoleErrorCount: facts.consoleErrors.length,
        failedRequestCount: facts.failedRequests.length,
      }
    },
  }

  return {
    async action(name, payload = {}) {
      const handler = actions[name]
      assert(handler !== undefined, `WEB_BROWSER_ACTION: unsupported action ${JSON.stringify(name)}`)
      if (closePromise !== undefined) throw new Error('WEB_BROWSER_ACTION: the Web Browser page is closed')
      // The shared resource owner joins the whole action, not only its
      // individual page/context producers.
      return await browser.track(async () => await handler(payload))
    },
    observation() {
      return { ...facts }
    },
    async close({ abnormal = false } = {}) {
      if (closePromise === undefined) {
        closePromise = (async () => {
          // The shared resource owner closes the real pages, contexts,
          // connection and BrowserServer; the facade only clears its refs
          // after that settlement.
          await browser.close({ abnormal })
          page = undefined
          context = undefined
          facts.pageOpened = false
          facts.shellReady = false
          publish('web-browser-closed', { abnormal })
          return { closed: true }
        })()
      }
      return await closePromise
    },
  }
}
