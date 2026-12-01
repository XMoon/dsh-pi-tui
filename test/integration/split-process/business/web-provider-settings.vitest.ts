/**
 * Web Search / Fetch provider settings: the real PiTui Settings page over ONE
 * real Split Host. The fixture seeds the official rc.2 baseline through the
 * official Settings/Credentials services; every later write is a real page
 * gesture, persisted by the official revision-checked writer.
 *
 * Evidence level: two real Split TUI Clients, the installed candidate Host, the
 * official settings document, the real Settings CAS and the fixture's official
 * mutation ingress counters.
 */

import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'

import { expect, test } from 'vitest'

import {
  createSplitProcessScene,
  type SplitProcessClient,
  type SplitProcessHostHandle,
  type SplitProcessScene,
} from '../../../support/split-process-fixture.ts'
import {
  BILLING_LABELS,
  COUNT_CANDIDATES,
  CREDENTIAL_REF,
  FETCH_API_PROVIDER_LABEL,
  HTTP_PROVIDER_LABEL,
  MESSAGES_PROVIDER_LABEL,
  OVERRIDE_REQUEST_FILE,
  OVERRIDE_UNSET_FACT,
  ROW,
  SEARCH_API_PROVIDER_LABEL,
  WEB_API_NS,
  WEB_NS,
  WEB_PROVIDER_REQUEST_FILE,
  WEB_ROW_LABELS,
  confirmCandidate,
  leaveWebPage,
  namespaceConfig,
  openWebRow,
  openWebSettingsPage,
  selectCandidate,
  selectDeploymentDefault,
  settingsDocumentPath,
  snapshot,
  waitForCurrentValue,
  waitForListRowValue,
  waitForScreenText,
} from '../../../support/split-process-web-provider-page.ts'

const SEED_COUNT = 10
const SEED_BASE_URL = 'http://web-user:web-masked@127.0.0.1:9/v1/web-search?token=web-query'

function clientDirectories(scene: SplitProcessScene, label: string): { cwd: string; home: string } {
  const root = join(scene.workDir, 'clients', label)
  const cwd = join(root, 'cwd')
  const home = join(root, 'home')
  mkdirSync(cwd, { recursive: true, mode: 0o700 })
  mkdirSync(home, { recursive: true, mode: 0o700 })
  return { cwd, home }
}

function readC1Events(root: string): Array<Record<string, any>> {
  const path = join(root, 'events.jsonl')
  if (!existsSync(path)) return []
  return readFileSync(path, 'utf8').split('\n').filter(Boolean).flatMap(line => {
    try {
      return [JSON.parse(line)]
    } catch {
      return []
    }
  })
}

async function waitForC1(
  root: string,
  kind: string,
  label: string,
  predicate: (event: Record<string, any>) => boolean = () => true,
  timeoutMs = 120_000,
): Promise<Record<string, any>> {
  const started = Date.now()
  for (;;) {
    const event = readC1Events(root).find(candidate => candidate.kind === kind && predicate(candidate))
    if (event !== undefined) return event
    if (Date.now() - started >= timeoutMs) throw new Error(`${label}: the Host fixture never recorded ${kind}`)
    await sleep(50)
  }
}

async function requestWebProvider(
  root: string,
  label: string,
  mode: 'automatic' | 'custom' | 'observe',
  value?: string,
): Promise<Record<string, any>> {
  const nonce = `web-provider-${String(Date.now())}-${String(Math.random()).slice(2, 8)}`
  writeFileSync(join(root, WEB_PROVIDER_REQUEST_FILE),
    JSON.stringify({ nonce, mode, ...(value === undefined ? {} : { value }) }), { mode: 0o600 })
  return await waitForC1(root, 'f3-web-provider', label, event => event.nonce === nonce)
}

async function requestOverride(root: string, op: 'set' | 'clear', label: string): Promise<Record<string, any>> {
  const nonce = `web-override-${String(Date.now())}-${String(Math.random()).slice(2, 8)}`
  writeFileSync(join(root, OVERRIDE_REQUEST_FILE), JSON.stringify({ nonce, op }), { mode: 0o600 })
  return await waitForC1(root, 'f3-search-override', label, event => event.nonce === nonce)
}

function totalMutations(event: Record<string, any>): number {
  return Object.values(event.mutationCounts ?? {}).reduce((sum: number, value) => sum + (typeof value === 'number' ? value : 0), 0)
}

async function assertPageFacts(client: SplitProcessClient, expected: {
  searchProviderLabel: string
  fetchProviderLabel: string
  count: number
  sendOriginalQuestion: boolean
  searchBilling: string
  fetchBilling: string
  searchAdvanced: string
  fetchAdvanced: string
  credentialState: string
}, label: string): Promise<void> {
  await openWebRow(client, ROW.searchProvider, `${label} search provider`)
  await waitForCurrentValue(client, expected.searchProviderLabel, `${label} search provider value`)
  await openWebRow(client, ROW.fetchProvider, `${label} fetch provider`)
  await waitForCurrentValue(client, expected.fetchProviderLabel, `${label} fetch provider value`)
  await openWebRow(client, ROW.count, `${label} result count`)
  await waitForCurrentValue(client, String(expected.count), `${label} result count value`)
  await openWebRow(client, ROW.sendOriginalQuestion, `${label} original question`)
  await waitForCurrentValue(client, expected.sendOriginalQuestion ? 'on' : 'off', `${label} original question value`)
  await openWebRow(client, ROW.searchBilling, `${label} search billing`)
  await waitForCurrentValue(client, expected.searchBilling, `${label} search billing value`)
  await openWebRow(client, ROW.fetchBilling, `${label} fetch billing`)
  await waitForCurrentValue(client, expected.fetchBilling, `${label} fetch billing value`)
  await openWebRow(client, ROW.searchAdvanced, `${label} search override`)
  await waitForScreenText(client, expected.searchAdvanced, `${label} search override value`)
  await openWebRow(client, ROW.fetchAdvanced, `${label} fetch override`)
  await waitForScreenText(client, expected.fetchAdvanced, `${label} fetch override value`)
  await openWebRow(client, ROW.credential, `${label} credential`, 'Reference: ')
  await waitForScreenText(client, `Reference: ${CREDENTIAL_REF}`, `${label} official credential reference`)
  await waitForScreenText(client, `State: ${expected.credentialState}`, `${label} credential state`)
}

async function closeClient(client: SplitProcessClient, label: string): Promise<void> {
  if (client.closed) return
  await leaveWebPage(client, `${label} exit`).catch(() => undefined)
  try {
    await client.exitGracefully()
    return
  } catch {
    // A sessionless Settings Client can lose the harness's active-session
    // handle; the same real editor keys still own its normal exit.
  }
  await client.type('/exit').catch(() => undefined)
  await client.press('Enter').catch(() => undefined)
  const deadline = Date.now() + 60_000
  for (;;) {
    const state = await client.state().catch(() => undefined)
    if (state?.exited === true) break
    if (Date.now() >= deadline) throw new Error(`${label}: the TUI did not exit`)
    await sleep(100)
  }
  const exit = await client.close()
  expect(exit, `${label} normal exit`).toEqual({ code: 0, signal: null })
}

test('web search and fetch settings persist through the real page and official CAS', async () => {
  const scene = await createSplitProcessScene()
  let host: SplitProcessHostHandle | undefined
  let clientA: SplitProcessClient | undefined
  let clientB: SplitProcessClient | undefined
  try {
    host = await scene.startHost({ scenario: 'web-provider-settings' })
    const root = host.workloadRoot
    expect(root, 'the provider settings Host has no workload root').toBeTruthy()
    const seed = await waitForC1(root!, 'f3-host-seed', 'the official Host seed')
    expect(seed.web, 'the official Host seed has no Web section').toBeDefined()
    expect(seed.web.searchProvider, 'the seed did not select the Search API').toBe('deepseek-search-api')
    expect(seed.web.fetchProvider, 'the seed did not select the Fetch API').toBe('deepseek-fetch-api')
    expect(seed.api?.count, 'the seeded result count').toBe(SEED_COUNT)
    expect(seed.api?.sendOriginalQuestion, 'the seeded Share Original Question').toBe(false)
    expect(seed.api?.searchBilling, 'the seeded Search Billing').toBe('auto')
    expect(seed.api?.fetchBilling, 'the seeded Fetch Billing').toBe('auto')
    expect(seed.api?.searchBaseURL, 'the seed already carries an override').toBeUndefined()
    expect(seed.api?.legacyKeys, 'the seed wrote a retired endpoint key').toEqual([])
    const documentPath = settingsDocumentPath(scene.installation.profileDir)

    clientA = await scene.startClient({
      label: 'web-settings-a',
      readAuthorityProof: true,
      ...clientDirectories(scene, 'web-settings-a'),
    })
    clientB = await scene.startClient({ label: 'web-settings-b', ...clientDirectories(scene, 'web-settings-b') })
    for (const [label, client] of [['A', clientA], ['B', clientB]] as const) {
      expect(client.readRecords().some(record => record?.m4b2s === 'surface-status' && record.sessionOpen === true),
        `${label}: the Settings surface opened a Session; it must be sessionless`).toBe(false)
    }

    const baseline = {
      searchProviderLabel: SEARCH_API_PROVIDER_LABEL,
      fetchProviderLabel: FETCH_API_PROVIDER_LABEL,
      count: SEED_COUNT,
      sendOriginalQuestion: false,
      searchBilling: BILLING_LABELS.auto,
      fetchBilling: BILLING_LABELS.auto,
      searchAdvanced: OVERRIDE_UNSET_FACT,
      fetchAdvanced: OVERRIDE_UNSET_FACT,
      credentialState: 'Configured',
    }
    await openWebSettingsPage(clientA, 'A baseline')
    await assertPageFacts(clientA, baseline, 'A baseline')
    await openWebSettingsPage(clientB, 'B baseline')
    await assertPageFacts(clientB, baseline, 'B baseline')
    await openWebRow(clientB, ROW.count, 'B baseline count')
    await waitForCurrentValue(clientB, String(baseline.count), 'B baseline count value')

    // ── Provider edits through the real page ─────────────────────────────
    await openWebRow(clientA, ROW.searchProvider, 'A search provider')
    await selectCandidate(clientA, 1, 'A search provider', MESSAGES_PROVIDER_LABEL)
    await confirmCandidate(clientA, MESSAGES_PROVIDER_LABEL, 'A search provider write')
    const webAfterServerSearch = namespaceConfig(documentPath, WEB_NS)
    expect(webAfterServerSearch?.searchProvider, 'the official web layer did not persist server-side search').toBe('deepseek-official')
    expect(webAfterServerSearch?.fetchProvider, 'the Fetch provider changed with the Search write').toBe('deepseek-fetch-api')
    const routeBefore = await requestWebProvider(root!, 'A search billing route before', 'observe')
    await openWebRow(clientA, ROW.searchBilling, 'A search billing route gate')
    const billingDetail = await waitForScreenText(clientA, 'Not selected', 'A search billing not selected')
    expect(billingDetail, 'the non-API Search route still offered a Billing write').not.toContain('Confirm [Enter]')
    await clientA.press('Enter')
    await sleep(300)
    const routeAfter = await requestWebProvider(root!, 'A search billing route after', 'observe')
    expect(totalMutations(routeAfter), 'the inert Billing row dispatched a mutation').toBe(totalMutations(routeBefore))

    await openWebRow(clientA, ROW.searchProvider, 'A search provider back')
    await selectCandidate(clientA, 2, 'A search provider back', SEARCH_API_PROVIDER_LABEL)
    await confirmCandidate(clientA, SEARCH_API_PROVIDER_LABEL, 'A search provider back write')
    await openWebRow(clientA, ROW.fetchProvider, 'A fetch provider')
    await selectCandidate(clientA, 0, 'A fetch provider', HTTP_PROVIDER_LABEL)
    await confirmCandidate(clientA, HTTP_PROVIDER_LABEL, 'A fetch provider write')
    await openWebRow(clientA, ROW.fetchProvider, 'A fetch provider back')
    await selectCandidate(clientA, 1, 'A fetch provider back', FETCH_API_PROVIDER_LABEL)
    await confirmCandidate(clientA, FETCH_API_PROVIDER_LABEL, 'A fetch provider back write')
    expect(namespaceConfig(documentPath, WEB_NS)?.fetchProvider,
      'the official web layer did not persist the Fetch API').toBe('deepseek-fetch-api')

    // ── Both Billing rows on their own exact fields ──────────────────────
    await openWebRow(clientA, ROW.searchBilling, 'A search billing')
    await selectCandidate(clientA, 1, 'A search billing', BILLING_LABELS.account)
    await confirmCandidate(clientA, BILLING_LABELS.account, 'A search billing write')
    expect(namespaceConfig(documentPath, WEB_API_NS)?.searchBilling, 'the Search Billing write').toBe('account')
    expect(namespaceConfig(documentPath, WEB_API_NS)?.fetchBilling, 'the Fetch Billing moved with the Search write').toBe('auto')
    await openWebRow(clientA, ROW.fetchBilling, 'A fetch billing')
    await selectCandidate(clientA, 2, 'A fetch billing', BILLING_LABELS['api-key'])
    await confirmCandidate(clientA, BILLING_LABELS['api-key'], 'A fetch billing write')
    expect(namespaceConfig(documentPath, WEB_API_NS)?.fetchBilling, 'the Fetch Billing write').toBe('api-key')
    expect(namespaceConfig(documentPath, WEB_API_NS)?.searchBilling, 'the Search Billing moved with the Fetch write').toBe('account')

    // ── Count and Share Original Question ────────────────────────────────
    await openWebRow(clientA, ROW.count, 'A result count')
    await selectCandidate(clientA, COUNT_CANDIDATES.indexOf('20'), 'A result count', '20')
    await confirmCandidate(clientA, '20', 'A result count write')
    await confirmCandidate(clientA, '20', 'A result count no-op', 'No changes')
    await openWebRow(clientA, ROW.sendOriginalQuestion, 'A original question')
    await selectCandidate(clientA, 0, 'A original question', 'on')
    await confirmCandidate(clientA, 'on', 'A original question write')
    expect(namespaceConfig(documentPath, WEB_API_NS)?.count, 'the persisted result count').toBe(20)
    expect(namespaceConfig(documentPath, WEB_API_NS)?.sendOriginalQuestion, 'the persisted Share Original Question').toBe(true)

    // ── Client B never received an optimistic push; `r` reads the Host ───
    await waitForListRowValue(clientB, ROW.count, String(SEED_COUNT), 'B cached count')
    await clientB.press('r')
    await waitForScreenText(clientB, 'Refreshed', 'B Host re-read')
    await openWebRow(clientB, ROW.count, 'B refreshed count')
    await waitForCurrentValue(clientB, '20', 'B refreshed count value')

    // ── The YAML-only override is a read-only Host fact ──────────────────
    const override = await requestOverride(root!, 'set', 'the official Search API override')
    expect(override.api?.searchBaseURL, 'the Host override was not committed').toBe(SEED_BASE_URL)
    await clientA.press('r')
    await sleep(500)
    await openWebRow(clientA, ROW.searchAdvanced, 'A search override')
    const overrideDetail = await waitForScreenText(clientA, 'Host YAML:', 'A masked override fact')
    expect(overrideDetail.includes('web-masked') || overrideDetail.includes('web-query'),
      'the page painted the raw override credential/query').toBe(false)
    await openWebRow(clientA, ROW.searchBilling, 'A overridden billing')
    const overridden = await waitForScreenText(clientA, 'Overridden by Host YAML', 'A overridden billing fact')
    expect(overridden, 'the overridden Billing row offered a write').not.toContain('Confirm [Enter]')
    const inertBefore = {
      web: namespaceConfig(documentPath, WEB_NS),
      webApi: namespaceConfig(documentPath, WEB_API_NS),
    }
    await clientA.press('Enter')
    await sleep(300)
    expect({
      web: namespaceConfig(documentPath, WEB_NS),
      webApi: namespaceConfig(documentPath, WEB_API_NS),
    }, 'an inert Enter on the Host-YAML read-only row wrote the USER layer').toEqual(inertBefore)
    await openWebRow(clientA, ROW.fetchBilling, 'A fetch billing after override')
    await selectCandidate(clientA, 1, 'A fetch billing after override', BILLING_LABELS.account)
    await confirmCandidate(clientA, BILLING_LABELS.account, 'A fetch billing after override write')
    expect(namespaceConfig(documentPath, WEB_API_NS)?.fetchBilling,
      'the Fetch Billing was not independently writable under the Search override').toBe('account')
    await requestOverride(root!, 'clear', 'the cleared Search API override')

    // ── The real Settings CAS rejects a stale revision ───────────────────
    const staleRequest = await clientA.readAuthority({ op: 'settings-stale-cas', namespace: WEB_API_NS })
    const stale = await clientA.waitForRecord(record => record.phase === 'settings-stale-cas'
      && record.nonce === staleRequest.nonce, 'the official Settings stale CAS witness', 120_000)
    expect(stale.firstOk, 'the first CAS mutation was refused').toBe(true)
    expect(stale.secondOk, 'the stale CAS mutation was accepted').toBe(false)
    expect(String(stale.secondMessage), 'the stale CAS did not use the official revision conflict').toMatch(/revision/u)

    // ── The mounted Remote ConfigPort refuses invalid writes (L5) ────────
    const invalidBefore = {
      web: namespaceConfig(documentPath, WEB_NS),
      webApi: namespaceConfig(documentPath, WEB_API_NS),
    }
    const invalidRequest = await clientA.readAuthority({ op: 'settings-negative-writes' })
    const invalid = await clientA.waitForRecord(record => record.phase === 'settings-negative-writes'
      && record.nonce === invalidRequest.nonce, 'the official Settings invalid-mutation witness', 120_000)
    expect(Array.isArray(invalid.attempts), 'the probe reported no invalid attempts').toBe(true)
    expect((invalid.attempts as Array<Record<string, any>>).map(attempt => attempt.attempt).sort(),
      'the probe did not exercise every invalid write').toEqual([
      'count-51',
      'count-zero',
      'invalid-fetch-provider',
      'invalid-search-provider',
    ])
    expect((invalid.attempts as Array<Record<string, any>>).every(attempt => attempt.rejected === true),
      'the mounted Remote ConfigPort accepted an invalid Web mutation').toBe(true)
    expect(invalid.customRouteSeeded, 'the official custom-route seed was refused').toBe(true)
    expect((invalid.customRouteRefusal as Record<string, any> | undefined)?.rejected,
      'the mounted port replaced an official custom provider route').toBe(true)
    // The L5 probe's custom-route seed is its own real official write (restored
    // to the default route); the INVALID attempts themselves must persist
    // nothing: no invalid provider, count or route reaches the profile.
    const invalidAfter = namespaceConfig(documentPath, WEB_NS)
    expect(invalidAfter?.searchProvider, 'an invalid Search provider persisted')
      .toBe(invalidBefore.web?.searchProvider)
    expect(invalidAfter?.fetchProvider, 'an invalid Fetch provider persisted')
      .not.toBe('legacy-custom-fetch')
    expect(invalidAfter?.fetchProvider, 'an invalid Search provider replaced the Fetch provider')
      .not.toBe('legacy-custom-search')
    expect(namespaceConfig(documentPath, WEB_API_NS), 'an invalid Web mutation persisted a count/route change')
      .toEqual(invalidBefore.webApi)

    // ── Client A reconnects its real carrier; values do not roll back ────
    const beforeReconnect = await clientA.waitForSurfaceStatus(
      status => typeof status.generationId === 'number', 'A generation', 60_000)
    await clientA.signal('SIGUSR1')
    await clientA.waitForSurfaceStatus(status => typeof status.generationId === 'number'
      && status.generationId !== beforeReconnect.generationId, 'A reconnected generation', 120_000)
    await openWebSettingsPage(clientA, 'A reconnect page')
    await openWebRow(clientA, ROW.count, 'A count after reconnect')
    await waitForCurrentValue(clientA, '11', 'A count after reconnect')

    // The L5 custom-route seed restores the official default route; put the
    // Fetch API provider back so the remaining Billing/readback rows stay on
    // their declared route.
    await openWebRow(clientA, ROW.fetchProvider, 'A fetch provider after L5')
    await selectCandidate(clientA, 1, 'A fetch provider after L5', FETCH_API_PROVIDER_LABEL)
    await confirmCandidate(clientA, FETCH_API_PROVIDER_LABEL, 'A fetch provider after L5 write')

    // ── A real deployment-default reset is an UNSET, not an explicit write ─
    await openWebRow(clientA, ROW.searchProvider, 'A reset set-up')
    await selectCandidate(clientA, 1, 'A reset set-up', MESSAGES_PROVIDER_LABEL)
    await confirmCandidate(clientA, MESSAGES_PROVIDER_LABEL, 'A reset set-up write')
    expect(namespaceConfig(documentPath, WEB_NS)?.searchProvider,
      'the reset set-up did not persist its explicit provider').toBe('deepseek-official')
    await openWebRow(clientA, ROW.searchProvider, 'A deployment-default reset')
    await selectDeploymentDefault(clientA, 'A deployment-default reset')
    await confirmCandidate(clientA, 'Automatic', 'A deployment-default reset')
    expect(namespaceConfig(documentPath, WEB_NS)?.searchProvider,
      'the deployment-default row wrote an explicit provider instead of restoring the USER selection')
      .toBeUndefined()
    // The same page still offers the explicit candidate: prove the reset is a
    // distinct product action, then restore the seed document value.
    await openWebRow(clientA, ROW.searchProvider, 'A reset explicit set')
    await selectCandidate(clientA, 2, 'A reset explicit set', SEARCH_API_PROVIDER_LABEL)
    await confirmCandidate(clientA, SEARCH_API_PROVIDER_LABEL, 'A reset explicit set')
    expect(namespaceConfig(documentPath, WEB_NS)?.searchProvider,
      'the explicit candidate after the reset did not persist').toBe('deepseek-search-api')

    // ── Restore the shared baseline and leave no sentinel behind ─────────
    await clientA.press('r')
    await sleep(500)
    for (const [label, row, candidate, value] of [
      ['search billing', ROW.searchBilling, 0, BILLING_LABELS.auto],
      ['fetch billing', ROW.fetchBilling, 0, BILLING_LABELS.auto],
      ['result count', ROW.count, COUNT_CANDIDATES.indexOf(String(SEED_COUNT)), String(SEED_COUNT)],
      ['original question', ROW.sendOriginalQuestion, 1, 'off'],
    ] as const) {
      await openWebRow(clientA, row, `A restore ${label}`)
      await selectCandidate(clientA, candidate, `A restore ${label}`, value)
      await confirmCandidate(clientA, value, `A restore ${label}`)
    }
    await openWebRow(clientA, ROW.credential, 'A credential', 'Reference: ')
    await waitForScreenText(clientA, `Reference: ${CREDENTIAL_REF}`, 'A credential reference')
    await waitForScreenText(clientA, 'State: Configured', 'A credential state')
    const corpus = [
      await clientA.text(),
      await clientB.text(),
      readFileSync(documentPath, 'utf8'),
      ...readC1Events(root!).map(event => JSON.stringify(event)),
    ].join('\n')
    expect(corpus.includes('sk-web-sentinel') || /\bsk-[A-Za-z0-9]{8,}/u.test(corpus),
      'the stored credential value leaked into the page, document or diagnostics').toBe(false)

    await closeClient(clientA, 'A')
    clientA = undefined
    await closeClient(clientB, 'B')
    clientB = undefined
    await scene.stopHost(host)
    host = undefined
    const restored = await waitForC1(root!, 'f3-credential-restored', 'the credential restore')
    expect(restored.hadPrevious, 'the fixture restored no previous credential').toBe(false)
    const credentials = readFileSync(join(scene.installation.dshHome, '.credentials.yaml'), 'utf8')
    expect(credentials.includes('sk-web-sentinel'), 'the fixture sentinel survived teardown').toBe(false)
    expect(seed.sentinelDigest, 'the seed carried no sentinel digest').toMatch(/^[0-9a-f]{16}$/u)
  } finally {
    if (clientA !== undefined && !clientA.closed) await closeClient(clientA, 'A cleanup').catch(() => undefined)
    if (clientB !== undefined && !clientB.closed) await closeClient(clientB, 'B cleanup').catch(() => undefined)
    if (host !== undefined && !host.exited) await scene.stopHost(host).catch(() => undefined)
    await scene.dispose()
  }
})
