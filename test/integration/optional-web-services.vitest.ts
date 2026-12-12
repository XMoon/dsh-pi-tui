/**
 * Host-side Optional bundle prerequisites and real service/tool routes.
 * Controlled local HTTP replaces external providers only. No browser or
 * microphone interaction is claimed by this fixture.
 */
import assert from 'node:assert/strict'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { join } from 'node:path'
import { test } from 'vitest'
import { executeModelToolFixture } from '@deepseek-ai/dsh-tool-testkit'
import { SessionId } from '@deepseek-ai/dsh-session'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import {
  skippedInstallationReason,
  startOptionalBundleHost,
  type OptionalBundleId,
} from '../support/optional-bundle-fixture.ts'

const B02 = '@deepseek-ai/dsh-experimental-voice-input-bundle' satisfies OptionalBundleId
const B04 = '@deepseek-ai/dsh-experimental-inspector-profile' satisfies OptionalBundleId
const B06 = '@deepseek-ai/dsh-experimental-cot-translation-bundle' satisfies OptionalBundleId
const B12 = '@deepseek-ai/dsh-experimental-plugin-market-bundle' satisfies OptionalBundleId

interface LocalServer {
  readonly url: string
  readonly requests: number
  close(): Promise<void>
}

/** One controlled HTTP endpoint that replaces ONLY the external transport. */
async function localServer(handler: (request: IncomingMessage, response: ServerResponse, body: string) => void): Promise<LocalServer> {
  let requests = 0
  const server = createServer((request, response) => {
    const chunks: Buffer[] = []
    request.on('data', chunk => chunks.push(chunk))
    request.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8')
      requests += 1
      handler(request, response, body)
    })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (address === null || typeof address === 'string') throw new Error('local server did not bind')
  return {
    url: `http://127.0.0.1:${address.port}`,
    get requests() { return requests },
    async close() {
      await new Promise<void>(resolve => server.close(() => resolve()))
    },
  }
}

test('the voice bundle exposes unprepared Host-local speech and releases it after disable and restart', async t => {
  const skip = skippedInstallationReason([B02])
  if (skip) t.skip(skip)
  const lifecycle = { after: t.onTestFinished }
  let host = await startOptionalBundleHost(lifecycle, { bundles: [B02] })
  const speech = host.ctx.get('speechToText') as {
    snapshot(): {
      selection: { providerId: string; language: string }
      providers: readonly {
        id: string
        location: string
        downloadSources?: readonly { url: string }[]
        setupEstimate?: { recommendedDiskBytes: number }
        preparation: { phase: string; message?: string }
      }[]
    }
  }
  const snapshot = speech.snapshot()
  assert.equal(snapshot.selection.providerId, 'sensevoice-local')
  const local = snapshot.providers.find(provider => provider.id === 'sensevoice-local')
  assert.ok(local !== undefined, 'the local SenseVoice provider is really registered')
  assert.equal(local.location, 'host-local')
  assert.ok((local.downloadSources?.length ?? 0) > 0, 'the local model download source is a real prerequisite')
  assert.ok(local.setupEstimate !== undefined, 'the model preparation estimate is exposed')
  assert.equal(local.preparation.phase, 'unprepared', 'the isolated Host has no model; readiness is exactly unprepared')
  assert.ok(host.ctx.get('speechController') !== undefined,
    'the authenticated API speech controller row is mounted separately from the local provider')
  // The TUI has no microphone surface: nothing in this Host test claims one.

  const disabled = await host.pluginManager.setBundleEnabled(B02, false) as { application: string }
  assert.equal(disabled.application, 'restart-required')
  host = await host.restart()
  assert.equal(host.ctx.get('speechToText'), undefined, 'the speech service is released with the bundle')
})

test('the inspector bundle stays pending in the Host profile without its web transport', async t => {
  const skip = skippedInstallationReason([B04])
  if (skip) t.skip(skip)
  const lifecycle = { after: t.onTestFinished }
  const host = await startOptionalBundleHost(lifecycle, { bundles: [B04] })
  assert.equal(host.ctx.get('inspector'), undefined, 'no inspector service is fabricated without webServer/connection')
  const entry = host.loaderEntries().find(candidate => candidate.id === 'experimental-inspector')
  assert.ok(entry !== undefined, 'the real inspector Loader row is present')
  assert.equal(entry.state, 0, 'the real Loader row is pending (Cordis state 0), not active')
  // The exact prerequisites the row waits for are absent from this profile.
  assert.equal(host.ctx.get('webServer'), undefined)
  assert.equal(host.ctx.get('connection'), undefined)
})

test('the translator uses the configured providers and propagates HTTP failure and cancellation', async t => {
  const skip = skippedInstallationReason([B06])
  if (skip) t.skip(skip)
  const lifecycle = { after: t.onTestFinished }
  let mode: 'ok' | 'error' = 'ok'
  const server = await localServer((request, response, body) => {
    if (mode === 'error') {
      response.writeHead(500).end('failed')
      return
    }
    assert.equal(request.method, 'POST')
    response.writeHead(200, { 'content-type': 'application/json' })
    if (request.url?.startsWith('/google')) {
      // google-form-v1: urlencoded q -> [[[translatedText, ...]]]
      const query = new URLSearchParams(body)
      response.end(JSON.stringify([[[`G:${query.get('q') ?? ''}`, 'source', null, null, 10]]]))
      return
    }
    // bing-edge-v1: JSON string array -> [{translations:[{text}]}]
    const text = JSON.parse(body) as string[]
    response.end(JSON.stringify([{ translations: [{ text: `TRANSLATED:${text[0]}` }] }]))
  })
  t.onTestFinished(() => server.close())
  const host = await startOptionalBundleHost(lifecycle, {
    bundles: [B06],
    patches: [{
      id: 'translator',
      config: {
        provider: 'bing',
        bingEndpoint: `${server.url}/translate`,
        googleEndpoint: `${server.url}/google`,
        timeoutMs: 5_000,
      },
    }] as never,
  })
  const translator = host.ctx.get('translator') as {
    availableProviders(signal?: AbortSignal): Promise<readonly string[]>
    resolve(request: { text: string; targetLanguage: string; provider?: 'google' | 'bing' }): unknown
    translate(spec: unknown, signal?: AbortSignal): Promise<string>
  }
  const providers = await translator.availableProviders()
  assert.deepEqual([...providers].sort(), ['bing', 'google'], 'only anonymous providers are available without an account')
  const spec = translator.resolve({ text: 'private reasoning text', targetLanguage: 'zh' })
  const translated = await translator.translate(spec)
  assert.equal(translated, 'TRANSLATED:private reasoning text',
    'the real translator route sent the reasoning text to the controlled endpoint and parsed its response')

  const googleSpec = translator.resolve({ text: 'google reasoning text', targetLanguage: 'zh', provider: 'google' })
  assert.equal(await translator.translate(googleSpec), 'G:google reasoning text',
    'the second anonymous provider route is exercised through the same real translator service')

  mode = 'error'
  const failing = translator.resolve({ text: 'another private reasoning', targetLanguage: 'zh' })
  await assert.rejects(() => translator.translate(failing), /TRANSLATION_HTTP_ERROR|failed/u)

  mode = 'ok'
  const beforeCancel = server.requests
  const controller = new AbortController()
  controller.abort()
  const cancelled = translator.resolve({ text: 'cancelled text', targetLanguage: 'zh' })
  await assert.rejects(() => translator.translate(cancelled, controller.signal))
  assert.equal(server.requests, beforeCancel, 'a pre-aborted translation never contacts the provider')
})

test('the configured market serves the Creator tool but not other presets and rejects invalid sources', async t => {
  const skip = skippedInstallationReason([B12])
  if (skip) t.skip(skip)
  const lifecycle = { after: t.onTestFinished }
  const index = {
    format: 1,
    title: { en: 'Local Test Index' },
    metadata: { categories: {}, labels: {}, sortKeys: {} },
    plugins: [{
      name: '@vendor/local-plugin',
      description: { en: 'A local-only market entry' },
      metadata: { keywords: [], labels: [], sortKeys: {} },
      versions: [{
        version: '1.0.0',
        publishTimestamp: 1,
        source: { type: 'npm' },
        engines: { dsh: '>=0.2.1-rc.2' },
      }],
    }],
  }
  const server = await localServer((request, response) => {
    if (request.url?.includes('broken')) {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end('{"format":1,"title":{}}')
      return
    }
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify(index))
  })
  t.onTestFinished(() => server.close())
  const indexUrl = `${server.url}/index.json`
  const brokenUrl = `${server.url}/broken.json`
  // The composition carries a USER-CONFIGURED source; the bundle itself ships
  // no default marketplace (verified below on a plain Host).
  const plain = await startOptionalBundleHost(lifecycle, { bundles: [B12] })
  const plainMarket = plain.ctx.get('pluginMarket') as { listIndexes(): readonly unknown[] }
  assert.deepEqual(plainMarket.listIndexes(), [], 'there is no official default marketplace')
  await plain.dispose()
  const host = await startOptionalBundleHost(lifecycle, {
    bundles: [B12],
    presets: true,
    patches: [{ id: 'plugin-market', config: { indexes: [indexUrl, brokenUrl], fetchTimeoutMs: 5_000 } }] as never,
  })
  const market = host.ctx.get('pluginMarket') as {
    listIndexes(): readonly { url: string }[]
    search(url: string, query: { offset: number; limit: number; sort: { kind: 'index' } }): Promise<{ entries: readonly { name: string }[]; total: number }>
  }
  assert.deepEqual(market.listIndexes().map(source => source.url), [indexUrl, brokenUrl])
  await assert.rejects(
    () => market.search(`${server.url}/missing.json`, { offset: 0, limit: 10, sort: { kind: 'index' } }),
    /unknown-index|Not a configured index source/u,
  )
  await assert.rejects(
    () => market.search(brokenUrl, { offset: 0, limit: 10, sort: { kind: 'index' } }),
    /invalid-index|fetch-failed|invalid-index-url|must be an array/u,
  )
  // The market tool is a PRESET-scoped Host tool, not a global/TUI one. The
  // generated `standard`/`ptc` presets declare it disabled; `cordis` enables
  // it when the profile context + market service are mounted; `minimal` never
  // declares it. This is the real Creator/agent-scope boundary.
  assert.equal(host.ctx.tools.get('plugin_market'), undefined)
  const presets = host.ctx.get('agentPresets') as { select(agent: unknown, preset: string): Promise<unknown> }
  const cordis = await host.createAgent(SessionId('optional-bundle-b12-cordis'), { cwd: join(host.root, 'work') })
  await presets.select(cordis, 'cordis')
  assert.equal(host.hasTool('plugin_market', cordis), true,
    'the market tool is reachable in the cordis preset when the market service is mounted')
  const listed = await executeModelToolFixture(host.ctx, {
    signal: new AbortController().signal,
    callId: ToolCallId('optional-bundle-b12-market'),
    name: 'plugin_market',
    arguments: { action: 'list_indexes' },
    agent: cordis,
  }) as { isError?: boolean; content?: readonly { type?: string; text?: string }[] }
  assert.notEqual(listed.isError, true)
  const indexList = (listed.content ?? []).map(block => block.text ?? '').join('')
  assert.match(indexList, new RegExp(indexUrl.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')),
    'the Creator tool reads the SAME configured index source as the Host service')
  const plugins = await executeModelToolFixture(host.ctx, {
    signal: new AbortController().signal,
    callId: ToolCallId('optional-bundle-b12-market-plugins'),
    name: 'plugin_market',
    arguments: { action: 'list_plugins', target: indexUrl, query: 'local' },
    agent: cordis,
  }) as { isError?: boolean; content?: readonly { type?: string; text?: string }[] }
  assert.notEqual(plugins.isError, true)
  assert.match((plugins.content ?? []).map(block => block.text ?? '').join(''), /@vendor\/local-plugin/u,
    'the Creator tool lists the real plugin from the configured index')
  for (const preset of ['standard', 'ptc', 'minimal']) {
    const agent = await host.createAgent(SessionId(`market-${preset}`), { cwd: join(host.root, 'work') })
    await presets.select(agent, preset)
    assert.equal(host.hasTool('plugin_market', agent), false, `${preset} must not expose the Creator-only tool`)
  }
})
