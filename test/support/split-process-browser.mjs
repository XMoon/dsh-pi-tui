/**
 * The ONE Supervisor-owned Browser resource for the split-process Browser
 * cases. Account and Web are two consumers of the same launch, connection,
 * context and close ownership; this module owns only that resource portion.
 * Neither consumer receives the Playwright objects through the Worker IPC.
 *
 * The kernel identity and terminal observer are supplied by the Supervisor so
 * a launched Chromium child is proved by pid + birth, never by a process name
 * or a directory scan.
 *
 * @module support/split-process-browser
 */

import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, isAbsolute, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

const BROWSER_CLOSE_TIMEOUT_MS = 10_000

function assert(condition, message) {
  if (!condition) throw new Error(message)
}

/**
 * Resolve and validate the externally provisioned Playwright/Chromium pair.
 * A missing or mismatched tool is INPUT_UNQUALIFIED, never a skippable test.
 */
export function browserInputs() {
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

export function assertBrowserInput() {
  browserInputs()
}

/**
 * One shared Browser resource owner.
 *
 * The owner never exposes its Playwright page, context, connection or
 * BrowserServer outside this module and its in-Supervisor consumer facade.
 * Every async producer is tracked before it starts; close joins them and
 * requires the captured Chromium kernel identity to reach its terminal state.
 *
 * @param options.checkpointPrefix - the receipt/checkpoint point prefix.
 * @param options.captureKernelIdentity - Supervisor kernel identity capture.
 * @param options.browserProcessTerminal - Supervisor kernel terminal observer.
 * @param options.onCheckpoint - Supervisor safe-fact publisher.
 */
export function createBrowserResource({
  checkpointPrefix = 'process-browser',
  captureKernelIdentity,
  browserProcessTerminal,
  onCheckpoint,
} = {}) {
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
    toolVersions: null,
    operationsJoined: 0,
    producerJoinTimedOut: false,
  }
  let inputs
  let launchPromise
  let browserServer
  let connection
  let closePromise
  let admissionOpen = true
  const operations = new Set()
  const contexts = new Set()
  const pages = new Set()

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

  const publish = (point = `${checkpointPrefix}-state`) => onCheckpoint?.(point, {
    workerPid: process.pid,
    ...facts,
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

  const closeResource = async (resource, label, abnormal, closePromises) => {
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
    if (browserServer !== undefined) return browserServer
    if (launchPromise !== undefined) return await launchPromise
    inputs ??= browserInputs()
    facts.toolVersions = inputs.versions
    // The tracked closure invokes the real public launch synchronously and
    // registers its actual in-flight promise; the pending checkpoint below
    // therefore describes a real acquisition under the shared admission. The
    // pre-handle window is naturally short and may be missed.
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
    facts.launchInvoked = true
    facts.launchPending = true
    publish(`${checkpointPrefix}-launch-pending`)
    return await launchPromise
  }

  const connect = async () => {
    await ensureStarted()
    if (connection !== undefined) return connection
    return await track(async () => {
      connection = await inputs.playwright.chromium.connect(browserServer.wsEndpoint())
      return connection
    })
  }

  return {
    /** Run one in-Supervisor Browser operation under the shared admission. */
    track,
    /** Launch the owned BrowserServer if it is not running yet. */
    async prepare() {
      await ensureStarted()
      return facts
    },
    /**
     * Close the current connection while keeping the BrowserServer. The
     * Account facade uses this to keep its existing per-action replacement
     * semantics; it is never exposed outside the Supervisor.
     */
    async disposeConnection() {
      if (connection === undefined) return
      const owned = connection
      await owned.close()
      if (connection === owned) connection = undefined
    },
    /** One persistent connection to the owned BrowserServer. */
    async connection() {
      return await connect()
    },
    /**
     * Create one real Browser context. The caller owns its logical lifetime,
     * but the shared resource owner guarantees it is closed on settlement.
     */
    async newContext(options = { viewport: { width: 1400, height: 900 } }) {
      const browserConnection = await connect()
      return await track(async () => {
        const context = await browserConnection.newContext(options)
        contexts.add(context)
        context.once('close', () => contexts.delete(context))
        return context
      })
    },
    /** Create one page inside a context owned by this resource. */
    async newPage(context) {
      assert(context !== undefined, 'the Browser page requires an owned context')
      return await track(async () => {
        const page = await context.newPage()
        pages.add(page)
        page.once('close', () => pages.delete(page))
        return page
      })
    },
    /** Close one page early; it must never be reused afterwards. */
    async closePage(page) {
      if (page === undefined) return
      await page.close()
      pages.delete(page)
    },
    /** Close one context early; all its pages are covered by this close. */
    async closeContext(context) {
      if (context === undefined) return
      await context.close()
      contexts.delete(context)
    },
    observation() {
      return { ...facts }
    },
    async close({ abnormal = false } = {}) {
      if (closePromise !== undefined) return await closePromise
      admissionOpen = false
      closePromise = (async () => {
        const producers = [...new Set([launchPromise, ...operations]
          .filter(promise => promise !== undefined))]
        const producersSettled = Promise.allSettled(producers)
        // An abnormal close must stay bounded: a Worker disconnect can leave a
        // long page action or the real launch in flight. On timeout the
        // resources below are closed to reject the pending producers, then the
        // SAME producers must reach a real settlement; an unsettled producer is
        // a failure, never a clean terminal.
        let producerJoinTimedOut = false
        if (abnormal && producers.length > 0) {
          let joinTimer
          try {
            producerJoinTimedOut = await Promise.race([
              producersSettled.then(() => false),
              new Promise(resolve => {
                joinTimer = setTimeout(() => resolve(true), BROWSER_CLOSE_TIMEOUT_MS)
              }),
            ])
          } finally {
            clearTimeout(joinTimer)
          }
        } else {
          await producersSettled
        }
        facts.producerJoinTimedOut = producerJoinTimedOut
        if (browserServer !== undefined) {
          const child = browserServer.process()
          if (child.pid !== facts.browserPid) throw new Error('the BrowserServer process handle is not the captured Browser')
        }
        const closePromises = []
        let forced = false
        for (const page of [...pages]) {
          if (forced) break
          if (page.isClosed()) {
            pages.delete(page)
            continue
          }
          forced = await closeResource(page, 'Browser page', abnormal, closePromises)
          pages.delete(page)
        }
        for (const context of [...contexts]) {
          if (forced) break
          forced = await closeResource(context, 'Browser context', abnormal, closePromises)
          contexts.delete(context)
        }
        if (!forced && connection !== undefined) {
          forced = await closeResource(connection, 'Browser connection', abnormal, closePromises)
        }
        let serverClosed = false
        if (!forced && browserServer !== undefined) {
          forced = await closeResource(browserServer, 'BrowserServer', abnormal, closePromises)
          serverClosed = true
        }
        // The pending launch may settle while the abort is closing resources:
        // that is a real late acquisition. It must be closed and its terminal
        // proven, never published as `not-launched`.
        if (!forced && browserServer !== undefined && !serverClosed) {
          forced = await closeResource(browserServer, 'BrowserServer', abnormal, closePromises)
          serverClosed = true
        }
        if (producerJoinTimedOut) {
          let settleTimer
          const joined = await Promise.race([
            producersSettled.then(() => true),
            new Promise(resolve => {
              settleTimer = setTimeout(() => resolve(false), BROWSER_CLOSE_TIMEOUT_MS)
            }),
          ])
          clearTimeout(settleTimer)
          if (!joined) throw new Error('the Browser close left a launch/action producer unsettled')
          // A launch that settled after the resource loops acquired a server
          // too late for the first close attempt.
          if (!forced && browserServer !== undefined && !serverClosed) {
            forced = await closeResource(browserServer, 'BrowserServer', abnormal, closePromises)
            serverClosed = true
          }
        }
        facts.operationsJoined = producers.length
        launchPromise = undefined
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
        connection = undefined
        contexts.clear()
        pages.clear()
        facts.browserClosed = true
        publish()
      })()
      return await closePromise
    },
  }
}
