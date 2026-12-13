/**
 * The installed candidate's Web observation facts for the split-process
 * Vitest Host/Client scenes: the declared Web Loader rows, the authenticated
 * launch-token -> cookie -> index -> boot-graph chain, one bounded SSE probe
 * and the first-run notice version the isolated Web fixture acknowledges.
 *
 * The Supervisor is the only consumer. The raw launch token and cookie stay
 * inside `readHostWebIndex`; a caller decides which facts cross its boundary.
 * No checkout fallback, no caching and no second Browser driver live here.
 *
 * @module support/split-process-web-observation
 */

import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { parse as parseYaml } from 'yaml'

import { SplitSmokeAssertionError } from '../../scripts/lib/split-smoke-diagnostics.mjs'
import { fetchStatus } from '../../scripts/lib/split-smoke-processes.mjs'

function assert(condition, message) {
  if (!condition) throw new SplitSmokeAssertionError(message)
}

/**
 * The official Web UI's first-run preview-notice version (ownership:
 * `@deepseek-ai/dsh-client-ui-settings-models` `WELCOME_NOTICE_VERSION`). The
 * isolated qualification acknowledges it through the row's own config, so the
 * notice never blocks the real Browser. An upstream version bump makes the
 * notice reappear and the Web scenes fail loudly instead of silently skipping
 * the UI.
 */
export const WEB_WELCOME_NOTICE_VERSION = '2026-09-28.1'

/**
 * Read the Web Loader rows the INSTALLED candidate package declares in its
 * generated bundle patch. This answers only "what does this packed package
 * declare", never "what is currently active": callers must read the live Host
 * status separately. No checkout fallback and no caching are allowed here.
 *
 * @param profilePackage - the installed `@xmoon76/dsh-pi-tui` package root.
 */
export function readDeclaredWebRows(profilePackage) {
  const patchPath = join(profilePackage, 'generated', 'web-access', 'cordis.patch.yml')
  let entries
  try {
    entries = parseYaml(readFileSync(patchPath, 'utf8'), {
      // office-kit's official `!!js` output-directory macro stays its verbatim
      // expression text; the generated layer owns that fixed fragment.
      customTags: [{ tag: 'tag:yaml.org,2002:js', resolve: value => value }],
    })
  } catch (error) {
    throw new SplitSmokeAssertionError(`the installed candidate has no readable Web declaration at ${patchPath}: ${error.message}`)
  }
  assert(Array.isArray(entries), `${patchPath}: the Web declaration must be a YAML sequence`)
  const groups = entries.filter(entry => entry !== null && typeof entry === 'object' && Array.isArray(entry.insert))
  assert(groups.length === 1, `${patchPath}: expected exactly ONE Web insert group, found ${groups.length}`)
  const rows = groups[0].insert
  assert(rows.length > 0, `${patchPath}: the Web insert group is empty`)
  const ids = new Set()
  return rows.map(row => {
    assert(row !== null && typeof row === 'object', `${patchPath}: every Web row must be an object`)
    assert(typeof row.id === 'string' && row.id !== '', `${patchPath}: a Web row has no id`)
    assert(typeof row.name === 'string' && row.name !== '', `${patchPath}: the "${row.id}" Web row has no package name`)
    assert(typeof row.disabled === 'boolean', `${patchPath}: the "${row.id}" Web row has no boolean disabled flag`)
    assert(!ids.has(row.id), `${patchPath}: the Web row id "${row.id}" is declared twice`)
    ids.add(row.id)
    if (row.inject !== undefined) {
      assert(Array.isArray(row.inject) && row.inject.every(value => typeof value === 'string'),
        `${patchPath}: the "${row.id}" Web row has an invalid inject list`)
    }
    if (row.config !== undefined) {
      assert(row.config !== null && typeof row.config === 'object' && !Array.isArray(row.config),
        `${patchPath}: the "${row.id}" Web row has an invalid config`)
    }
    return {
      id: row.id,
      name: row.name,
      disabled: row.disabled,
      ...(row.inject === undefined ? {} : { inject: row.inject }),
      ...(row.config === undefined ? {} : { config: row.config }),
    }
  })
}

/**
 * One bounded raw Server-Sent-Events probe: the first response facts and the
 * first decoded chunk (or the refusal). A non-stream response is drained and
 * reported by status alone.
 */
export async function sseProbe(origin, path, timeoutMs = 5_000) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetch(new URL(path, origin), { signal: controller.signal, cache: 'no-store' })
    const contentType = response.headers.get('content-type') ?? ''
    let chunk = ''
    if (contentType.startsWith('text/event-stream') && response.body !== null) {
      // Read until ONE complete SSE frame is available: the graph frame can be
      // larger than a single transport chunk.
      const reader = response.body.getReader()
      const decoder = new TextDecoder()
      const deadline = Date.now() + timeoutMs
      while (Date.now() < deadline) {
        const { value, done } = await reader.read()
        if (value !== undefined) chunk += decoder.decode(value, { stream: true })
        if (done || chunk.includes('\n\n')) break
      }
      await reader.cancel()
    } else {
      await response.body?.cancel()
    }
    return { status: response.status, contentType, chunk }
  } catch {
    return { status: 0, contentType: '', chunk: '' }
  } finally {
    clearTimeout(timer)
  }
}

/**
 * The official authenticated index chain: launch token -> 303 + signed cookie
 * -> 200 DSH index carrying the composed browser graph. Returns every fact so a
 * caller's predicate can assert them.
 */
export async function readHostWebIndex(origin, launch, label) {
  const token = new URL(launch.connectUrl).searchParams.get('token')
  const exchangeUrl = new URL('/', origin)
  exchangeUrl.searchParams.set('token', token)
  const exchange = await fetchStatus(exchangeUrl)
  const cookie = exchange.setCookie[0]?.split(';', 1)[0] ?? ''
  const index = cookie === ''
    ? { status: 0, body: '', headers: new Headers() }
    : await fetchStatus(`${origin}/`, { headers: { cookie } })
  const boot = /<script>\s*globalThis\["__DSH_BOOT__"\]\s*=\s*([\s\S]*?)<\/script>/u.exec(index.body)
  let graph
  if (boot !== null) {
    try {
      graph = JSON.parse(boot[1])
    } catch {
      graph = undefined
    }
  }
  return { label, token, cookie, exchange, index, graph, hasModuleLoader: index.body.includes('__ModuleLoader__') }
}
