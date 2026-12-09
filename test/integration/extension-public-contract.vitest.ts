import assert from 'node:assert/strict'
import { test } from 'vitest'
import { mountRealService } from '../support/extension-lifecycle-helpers.ts'
import { API_VERSION } from '../../src/extension/public-types.ts'

test('the mounted Stable API advertises its version and pre-surface capabilities', async ({ onTestFinished }) => {
  const { service, dispose } = await mountRealService()
  onTestFinished(dispose)
  const info = service.api()
  assert.equal(info.apiVersion, API_VERSION)
  assert.equal(info.apiVersion, 2)
  assert.ok(info.deprecations instanceof Map)
  for (const capability of ['slot.chrome.header.badge', 'slot.input.dock.item', 'slot.chrome.footer.status', 'slot.chrome.footer.item', 'slot.input.widget']) {
    assert.ok(info.capabilities.has(capability), capability)
  }
  assert.equal(info.capabilities.has('surface.snapshot'), false)
})

test('the runner health bridge is a CAPTURED REF: (slot, id) at invocation start, settlement against the ref', async () => {
  // The review's P2: the runner-facing protocol is a captured identity —
  // capture {slot, id, owner} at INVOCATION START and report settlements
  // against the ref (an HMR reload may replace the id with a new owner
  // by settle time; resolving from the LIVE registry at settle time
  // lands stale errors on the reloaded plugin).
  const { Context } = await import('@deepseek-ai/cordis')
  const Loader = (await import('@deepseek-ai/cordis-plugin-loader')).default
  const { apply: applyExtensionHost } = await import('../../src/extensions.ts')
  const { TUI_STARTUP_SERVICE } = await import('../../src/startup.ts')
  const ctx = new Context()
  try {
    await ctx.plugin(Loader)
    const startup = ctx.plugin((c) => {
      c.provide(TUI_STARTUP_SERVICE, {})
    })
    await startup
    await ctx.plugin(applyExtensionHost)
    const service = ctx.get('piTuiExtensions') as unknown as {
      registerTheme(contribution: { id: string; name: string; palette: unknown }): unknown
      _recordRegistryHealthRef(slot: string, id: string): { slot: string; id: string; owner: string } | undefined
      _recordRegistryError(ref: { slot: string; id: string; owner: string }, error: unknown): void
      _clearRegistryError(ref: { slot: string; id: string; owner: string }): void
      _ledger(): { healthSnapshot(): Array<{ id: string; owner: string; state: string; lastError?: string }> }
    }
    const themeFiber = ctx.plugin({ name: 'health-owner', apply(c) {
      const svc = c.get('piTuiExtensions') as unknown as { registerTheme(c: { id: string; name: string; palette: unknown }): unknown }
      svc.registerTheme({ id: 'health-theme', name: 'Health Theme', palette: {} })
    } })
    await themeFiber
    // Capture at invocation start (VALUE-addressed, the unified theme
    // protocol — the source-qualified selectable value); the settlement
    // reports against the captured ref.
    const selectable = 'plugin:health-owner/health-theme'
    const ref = service._recordRegistryHealthRef('theme', selectable)
    assert.ok(ref !== undefined, 'the capture must resolve the live contribution')
    assert.equal(ref.id, 'health-theme', 'the ref must carry the normalized contribution id')
    assert.ok(ref.owner.endsWith(':health-owner'), `the ref must carry the invoking owner: ${ref.owner}`)
    service._recordRegistryError(ref, new Error('palette boom'))
    const health = service._ledger().healthSnapshot()
    const record = health.find(entry => entry.id === 'health-theme')
    assert.ok(record !== undefined, 'the ref settlement must land the record')
    assert.equal(record.state, 'failed')
    assert.equal(record.lastError, 'palette boom')
    // Recovery through the same captured ref clears exactly this record.
    service._clearRegistryError(ref)
    const after = service._ledger().healthSnapshot().find(entry => entry.id === 'health-theme')
    assert.equal(after?.state, 'active', 'the ref clear must recover the record')
    // An UNKNOWN value yields no ref: the caller skips health reporting —
    // a ghost error must not mint a record. A BARE NAME (the old
    // protocol) also never resolves — a name is a label, not an identity
    // (the review's P2).
    assert.equal(service._recordRegistryHealthRef('theme', 'No Such Theme'), undefined)
    assert.equal(service._recordRegistryHealthRef('theme', 'Health Theme'), undefined,
      'a bare display name must never resolve a health ref')
    assert.equal(service._ledger().healthSnapshot().length, 1, 'a ghost error must not mint a health record')
    // The value/id cross-resolution (the review's P2): another theme whose
    // CONTRIBUTION ID equals this theme's SELECTABLE value string must not
    // shadow it — the value-addressed protocol resolves the VALUE only.
    const secondFiber = ctx.plugin({ name: 'id-clash-owner', apply(c) {
      const svc = c.get('piTuiExtensions') as unknown as { registerTheme(c: { id: string; name: string; palette: unknown }): unknown }
      svc.registerTheme({ id: 'plugin:health-owner/health-theme', name: 'other-name', palette: {} })
    } })
    await secondFiber
    const clashRef = service._recordRegistryHealthRef('theme', selectable)
    assert.ok(clashRef !== undefined)
    service._recordRegistryError(clashRef, new Error('value-first boom'))
    const clash = service._ledger().healthSnapshot().find(entry => entry.id === 'health-theme')
    assert.equal(clash?.lastError, 'value-first boom',
      'the value-addressed capture must win over a same-string contribution id')
    assert.ok(clash?.owner.endsWith(':health-owner'), `the error must land on the VALUED theme's owner: ${clash?.owner}`)
  } finally {
    await ctx.fiber.dispose()
  }
})

test('a captured health ref is a GENERATION FENCE: stale settlements never land on a reloaded owner', async () => {
  // The review's P2 HMR scenario: owner A starts an async contribution
  // (the ref is captured against A), A unloads and B reloads under the
  // SAME id — A's stale settlement (error OR success) must never mint a
  // record for B nor clear B's real failure.
  const { Context } = await import('@deepseek-ai/cordis')
  const Loader = (await import('@deepseek-ai/cordis-plugin-loader')).default
  const { apply: applyExtensionHost } = await import('../../src/extensions.ts')
  const { TUI_STARTUP_SERVICE } = await import('../../src/startup.ts')
  const ctx = new Context()
  try {
    await ctx.plugin(Loader)
    const startup = ctx.plugin((c) => {
      c.provide(TUI_STARTUP_SERVICE, {})
    })
    await startup
    await ctx.plugin(applyExtensionHost)
    const service = ctx.get('piTuiExtensions') as unknown as {
      registerTheme(contribution: { id: string; name: string; palette: unknown }): unknown
      _recordRegistryHealthRef(slot: string, id: string): { slot: string; id: string; owner: string } | undefined
      _recordRegistryError(ref: { slot: string; id: string; owner: string }, error: unknown): void
      _clearRegistryError(ref: { slot: string; id: string; owner: string }): void
      _ledger(): { healthSnapshot(): Array<{ id: string; owner: string; state: string; lastError?: string }> }
    }
    // Owner A registers the theme and an async invocation captures its ref
    // (VALUE-addressed — the source-qualified selectable value, stable
    // across HMR because the stableOwner is the plugin NAME).
    const fiberA = ctx.plugin({ name: 'gen-a', apply(c) {
      const svc = c.get('piTuiExtensions') as unknown as { registerTheme(c: { id: string; name: string; palette: unknown }): unknown }
      svc.registerTheme({ id: 'gen-theme', name: 'Gen Theme', palette: {} })
    } })
    await fiberA
    const selectable = 'plugin:gen-a/gen-theme'
    const refA = service._recordRegistryHealthRef('theme', selectable)
    assert.ok(refA !== undefined)
    // HMR: A unloads (its health record is untracked), B reloads the
    // same theme id under a NEW owner — but the SAME plugin name, so the
    // selectable value is identical (the persisted identity recovers).
    await (fiberA as { dispose(): Promise<void> }).dispose()
    const fiberB = ctx.plugin({ name: 'gen-a', apply(c) {
      const svc = c.get('piTuiExtensions') as unknown as { registerTheme(c: { id: string; name: string; palette: unknown }): unknown }
      svc.registerTheme({ id: 'gen-theme', name: 'Gen Theme', palette: {} })
    } })
    await fiberB
    const refB = service._recordRegistryHealthRef('theme', selectable)
    assert.ok(refB !== undefined)
    assert.notEqual(refB.owner, refA.owner, 'the reloaded owner must differ from the captured one')
    assert.equal(refB.id, 'gen-theme', 'the value resolves the same contribution id after reload')
    // A's STALE failure settles: the captured ref must not mint a NEW
    // record (A's health was untracked on dispose) and must not mark B's
    // fresh record failed.
    service._recordRegistryError(refA, new Error('stale boom'))
    let health = service._ledger().healthSnapshot()
    let record = health.find(entry => entry.id === 'gen-theme')
    assert.equal(health.filter(entry => entry.id === 'gen-theme').length, 1,
      'the stale settlement must not mint an extra health record')
    assert.equal(record?.state, 'active', 'the stale settlement must not fail the reloaded owner\'s record')
    assert.equal(record?.lastError, undefined, 'the stale error message must not reach the reloaded owner')
    // B's REAL failure lands on B and stays: A's stale SUCCESS settling
    // afterwards must not clear it.
    service._recordRegistryError(refB, new Error('real boom'))
    health = service._ledger().healthSnapshot()
    record = health.find(entry => entry.id === 'gen-theme')
    assert.ok(record !== undefined && record.state === 'failed' && record.lastError === 'real boom')
    service._clearRegistryError(refA)
    health = service._ledger().healthSnapshot()
    record = health.find(entry => entry.id === 'gen-theme')
    assert.equal(record?.state, 'failed', 'a stale clear must never clear the reloaded owner\'s real failure')
    assert.equal(record?.lastError, 'real boom')
    // B's own recovery still works.
    service._clearRegistryError(refB)
    assert.equal(service._ledger().healthSnapshot().find(entry => entry.id === 'gen-theme')?.state, 'active')
  } finally {
    await ctx.fiber.dispose()
  }
})

test('the invocation-time command health capture resolves a command registered AFTER submit (the dispatch window)', async () => {
  // The review's P2: the dispatch re-captures the command health ref at
  // INVOCATION time — it must NOT be gated on the submit-time id. A
  // plugin that registers during the async ensureSession phase is
  // therefore covered. This is the mechanism-level repro of that window:
  // a capture BEFORE registration is undefined, and a capture AFTER the
  // plugin appears resolves — exactly what the dispatch's second capture
  // relies on.
  const { Context } = await import('@deepseek-ai/cordis')
  const Loader = (await import('@deepseek-ai/cordis-plugin-loader')).default
  const { apply: applyExtensionHost } = await import('../../src/extensions.ts')
  const { TUI_STARTUP_SERVICE } = await import('../../src/startup.ts')
  const ctx = new Context()
  try {
    await ctx.plugin(Loader)
    const startup = ctx.plugin((c) => {
      c.provide(TUI_STARTUP_SERVICE, {})
    })
    await startup
    await ctx.plugin(applyExtensionHost)
    const service = ctx.get('piTuiExtensions') as unknown as {
      registerCommand(contribution: { id: string; name: string; description: string; handler: () => { kind: 'success' } }): unknown
      commands: { idFor(name: string): string | undefined }
      _recordRegistryHealthRef(slot: string, id: string): { slot: string; id: string; owner: string } | undefined
    }
    // SUBMIT time: the command is not registered yet — a submit-time
    // capture is undefined (the old gate short-circuited here and the
    // invocation was never health-tracked).
    assert.equal(service.commands.idFor('deploy'), undefined, 'pre-registration: no command id')
    assert.equal(service._recordRegistryHealthRef('command', 'deploy'), undefined)
    // The plugin loads during the async phase (HMR / first registration).
    const fiber = ctx.plugin({ name: 'late-command', apply(c) {
      const svc = c.get('piTuiExtensions') as unknown as { registerCommand(contribution: { id: string; name: string; description: string; handler: () => { kind: 'success' } }): unknown }
      svc.registerCommand({ id: 'deploy-cmd', name: 'deploy', description: 'deploy', handler: () => ({ kind: 'success' }) })
    } })
    await fiber
    // INVOCATION time: the re-capture resolves — the dispatched command
    // is the new owner's, and its failures land on it.
    const id = service.commands.idFor('deploy')
    assert.equal(id, 'deploy-cmd')
    const ref = service._recordRegistryHealthRef('command', id)
    assert.ok(ref !== undefined, 'the invocation-time capture must resolve the late-registered command')
    assert.ok(ref.owner.endsWith(':late-command'), `the ref must name the late-registering owner: ${ref.owner}`)
  } finally {
    await ctx.fiber.dispose()
  }
})
