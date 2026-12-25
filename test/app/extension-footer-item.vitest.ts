/**
 * The configurable footer item slot's independent Stable contract. A real
 * Cordis tree (startup + extension host) + a real TuiApp + VirtualTerminal
 * proves: registration through the PUBLIC service API, the canonical
 * `ext:<owner>/<id>` config key, live replace()/dispose(), the composer
 * rendering the item, the configurator listing it, and the legacy
 * chrome.footer.status slot staying untouched.
 * @module @xmoon76/dsh-pi-tui/extension-footer-item.vitest
 */

import assert from 'node:assert/strict'
import { createAppLifecycleGuard } from '../support/app-lifecycle-guard.ts'
import { afterEach, test } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import { Text } from '@xmoon76/pi-tui'
import { apply as applyExtensionHost } from '../../src/extensions.ts'
import type { FooterItemContribution } from '../../src/extension/public-types.ts'
import { SurfaceHost } from '../../src/extension/internal/surface-host.ts'
import { TuiApp } from '../../src/tui-app.ts'
import { enterChildDisplaySubject, exitChildDisplaySubject } from '../support/display-subject.ts'
import { TUI_STARTUP_SERVICE } from '../../src/startup.ts'
import { VirtualTerminal } from '../support/virtual-terminal.ts'
import { mountEmbeddedPage } from '../support/embedded-page-harness.ts'
import { waitForFrame } from '../support/frame-wait.ts'


/** Each app releases the process-global TUI slot at final dispose. */
const { started: startedApps, disposeAll: disposeStartedApps } = createAppLifecycleGuard<TuiApp>()
afterEach(() => {
  disposeStartedApps()
})

const waitForPaint = (vt: VirtualTerminal, predicate: (frame: string) => boolean) =>
  waitForFrame(() => vt.getViewport().join('\n'), predicate, () => vt.waitForRender())

/** Mount startup + extension host; returns the service + ledger. */
async function mountTree(ctx: Context): Promise<{ service: PiTuiExtensionServiceLike }> {
  await ctx.plugin(Loader)
  const startupFiber = ctx.plugin((c) => {
    c.provide(TUI_STARTUP_SERVICE, {})
  })
  await startupFiber
  const hostFiber = ctx.plugin(applyExtensionHost)
  await hostFiber
  return { service: ctx.get('piTuiExtensions') as unknown as PiTuiExtensionServiceLike }
}

interface PiTuiExtensionServiceLike {
  register<T>(slot: string, spec: { id: string; order?: number; description?: string }, value: T): {
    id: string
    replace(next: T): void
    dispose(): void
  }
  _ledger(): { snapshot(slot: string): { records: Array<{ id: string; owner: string; value: unknown }> } }
  attachSurface(bridge: { subscribe(listener: (state: unknown) => void): () => void }, capabilities: ReadonlySet<string>, surfaceId: string): void
}

/** Attach a live TuiApp + SurfaceHost to the tree. */
function attachApp(service: PiTuiExtensionServiceLike): { vt: VirtualTerminal; app: TuiApp; host: SurfaceHost } {
  const vt = new VirtualTerminal(100, 30)
  const ledger = service._ledger() as never
  const host = new SurfaceHost(ledger, () => app.requestRender())
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} }, { extensionHost: host })
  app.start()
  startedApps.add(app)
  host.attach({ header: new Text('', 0, 0), dock: new Text('', 0, 0), footer: new Text('', 0, 0) }, {
    surfaceId: host.surfaceId, generation: 1, width: 100, height: 30, fullscreen: false,
    focusedSeat: 'editor', themeId: 'dark', themeRevision: 0,
  })
  service.attachSurface(
    { subscribe: (listener) => host.subscribeState(listener as never) },
    host.capabilitiesOf() as ReadonlySet<string>,
    host.surfaceId,
  )
  return { vt, app, host }
}

test('a plugin registers a configurable footer item; the composer renders it under the canonical key', async () => {
  const ctx = new Context()
  try {
    const { service } = await mountTree(ctx)
    const { vt, app } = attachApp(service)
    // A third-party-shaped plugin registers through the PUBLIC API.
    const quota = service.register<FooterItemContribution>('chrome.footer.item', {
      id: 'quota',
      order: 200,
      description: 'API quota footer item',
    }, {
      label: 'API quota',
      defaultZone: 'right',
      importance: 50,
      segment: { spans: [{ text: 'quota 82%', tone: 'success' }], minWidth: 8 },
    })
    // The canonical config key: ext:<owner>/<id> (the fiber identity).
    const key = 'ext:root/quota'
    assert.ok(hostFooterIds(app).includes(key), `the canonical key must be exposed: ${key}`)
    // The SEGMENT's minWidth is the single min-width authority and MUST
    // reach the composer's item definition (the review's P2: the old
    // top-level duplicate was never forwarded).
    const def = app.getFooterItemRegistry().get(key)
    assert.equal(def?.minWidth, 8, `segment.minWidth must reach the item definition: ${JSON.stringify(def)}`)
    // And the composer honours it: at a width that cannot hold 8 cells,
    // the item is DROPPED (never truncated below its minWidth).
    const { FooterComposer } = await import('../../src/tui/footer/composer.ts')
    const { emptyStatusSnapshot } = await import('../../src/domain/status/types.ts')
    const composer = new FooterComposer(app.getFooterItemRegistry())
    const narrow = composer.render({
      snapshot: emptyStatusSnapshot(),
      layout: {
        schemaVersion: 1,
        rows: [{ left: [{ id: 'model' }], right: [{ id: key }] }],
      },
      width: 6,
      context: { taskBrowserAvailable: false, extensionFooterText: '' },
    })
    assert.ok(!narrow.includes('quota'), `below its minWidth the item must be dropped, never truncated:\n${narrow}`)
    // The DEPRECATED top-level minWidth is honored as a fallback when the
    // segment carries none (type-level compatibility), but the segment
    // WINS when both are set.
    service.register<FooterItemContribution>('chrome.footer.item', { id: 'legacy-width', order: 300 }, {
      label: 'Legacy width', segment: { spans: [{ text: 'legacy' }] }, minWidth: 12,
    })
    const legacyKey = 'ext:root/legacy-width'
    assert.equal(app.getFooterItemRegistry().get(legacyKey)?.minWidth, 12,
      'the deprecated top-level minWidth must still be honored when the segment has none')
    service.register<FooterItemContribution>('chrome.footer.item', { id: 'both-widths', order: 99 }, {
      label: 'Both widths', segment: { spans: [{ text: 'both' }], minWidth: 4 }, minWidth: 12,
    })
    const bothKey = 'ext:root/both-widths'
    assert.equal(app.getFooterItemRegistry().get(bothKey)?.minWidth, 4,
      'the segment minWidth must WIN over the deprecated top-level field')

    // A custom layout referencing the item renders it.
    app.setFooterLayout({
      schemaVersion: 1,
      rows: [{ left: [{ id: 'model' }], right: [{ id: key }] }],
    })
    app.setStatus({ model: 'm', cwd: 'c' })
    await waitForPaint(vt, view => view.includes('quota 82%'))
    let view = vt.getViewport().join('\n')
    assert.ok(view.includes('quota 82%'), `the extension item must render:\n${view}`)

    // replace() updates the LIVE render.
    quota.replace({
      label: 'API quota',
      defaultZone: 'right',
      importance: 50,
      segment: { spans: [{ text: 'quota 21%', tone: 'warning' }], minWidth: 8 },
    })
    await waitForPaint(vt, view => view.includes('quota 21%'))
    view = vt.getViewport().join('\n')
    assert.ok(view.includes('quota 21%'), `replace() must re-render:\n${view}`)
    assert.ok(!view.includes('quota 82%'), `the stale value must be gone:\n${view}`)

    // dispose() removes the item (the config reference stays — the render
    // skips it).
    quota.dispose()
    await waitForPaint(vt, view => !view.includes('quota 21%'))
    view = vt.getViewport().join('\n')
    assert.ok(!view.includes('quota 21%'), `a disposed item must not render:\n${view}`)
    app.stop()
  } finally {
    for (const runtime of [...ctx.registry.values()]) {
      for (const fiber of runtime.fibers) await Promise.resolve(fiber.dispose())
    }
  }
})

test('line breaks in a chrome.footer.item segment cannot add rows beyond the footer budget', async () => {
  const ctx = new Context()
  try {
    const { service } = await mountTree(ctx)
    const { vt, app } = attachApp(service)
    service.register<FooterItemContribution>('chrome.footer.item', { id: 'newline-item', order: 200 }, {
      label: 'Newline item',
      defaultZone: 'right',
      importance: 50,
      segment: { spans: [{ text: 'one\ntwo\nthree\nfour' }] },
    })
    const key = 'ext:root/newline-item'
    app.setFooterLayout({ schemaVersion: 1, rows: [{ left: [{ id: 'model' }], right: [{ id: key }] }] })
    app.setStatus({ model: 'm', cwd: 'c' })
    await waitForPaint(vt, view => view.includes('one'))
    const rows = app.footerRenderRowsForTest()
    assert.equal(rows.length, 1, `a right-zone footer row is budgeted as one physical line:\n${rows.join('\n')}`)
    assert.ok(rows[0]?.includes('one two three four'), `the segment text stays visible on that row:\n${rows[0]}`)
    app.stop()
  } finally {
    for (const runtime of [...ctx.registry.values()]) {
      for (const fiber of runtime.fibers) await Promise.resolve(fiber.dispose())
    }
  }
})

test('the configurator lists extension items in the Available section and can add them', async () => {
  const ctx = new Context()
  try {
    const { service } = await mountTree(ctx)
    const { vt, app } = attachApp(service)
    service.register<FooterItemContribution>('chrome.footer.item', {
      id: 'current',
      order: 100,
    }, {
      label: 'Kubernetes context',
      segment: { spans: [{ text: 'kube:prod' }] },
    })
    // Open the configurator: the extension item appears in Available.
    const { FooterConfiguratorModel } = await import('../../src/tui/footer/configurator-model.ts')
    const { DEFAULT_FOOTER_LAYOUT } = await import('../../src/domain/footer/presets.ts')
    const model = new FooterConfiguratorModel(DEFAULT_FOOTER_LAYOUT, app.getFooterItemRegistry())
    // The page is the Settings body, not a second overlay: stop the app's own
    // screen and mount the page with the body+bar grant on the same terminal.
    app.stop()
    const page = app.createFooterConfiguratorPanel({
      model,
      registry: app.getFooterItemRegistry(),
      sessionOnly: false,
      onSave: () => {},
      onCancel: () => {},
    })
    const mount = mountEmbeddedPage(vt, page)
    await waitForPaint(vt, view => view.includes('Select row to edit'))
    let view = vt.getViewport().join('\n')
    assert.ok(view.includes('Select row to edit'), `the configurator page must open:\n${view}`)
    // Enter Row 1, then open the Add picker: Available is a picker-only
    // pool now (the hierarchical editor's A action).
    vt.sendInput('\r')
    vt.sendInput('a')
    await waitForPaint(vt, view => view.includes('Search:'))
    view = vt.getViewport().join('\n')
    assert.ok(view.includes('Search:'), `the add picker must open:\n${view}`)
    // Type to search: the extension item's label matches the query.
    vt.sendInput('kube')
    await waitForPaint(vt, view => view.includes('Kubernetes context'))
    view = vt.getViewport().join('\n')
    assert.ok(view.includes('Kubernetes context'), `the extension item must be listed:\n${view}`)

    // Add the item (the model is the authority; the fixed preview renders
    // above the fold).
    vt.sendInput('\r')
    await waitForPaint(vt, view => view.includes('kube:prod'))
    const layout = model.preview()
    const added = layout.rows.some(row => [...row.left, ...row.right].some(ref => ref.id === 'ext:root/current'))
    assert.ok(added, 'the extension item must be added to the draft')
    assert.ok(model.addMatches().some(id => id === 'ext:root/current'), 'the definition stays addable for another placement')
    view = vt.getViewport().join('\n')
    assert.ok(view.includes('kube:prod'), `the added item must render in the preview:\n${view}`)
    mount.close()
    app.stop()
  } finally {
    for (const runtime of [...ctx.registry.values()]) {
      for (const fiber of runtime.fibers) await Promise.resolve(fiber.dispose())
    }
  }
})

test('named plugins keep distinct config keys; a same-plugin reload RECOVERS the key (HMR contract)', async () => {
  const ctx = new Context()
  try {
    const { service } = await mountTree(ctx)
    const { vt, app } = attachApp(service)
    // NAMED plugins: the owner is the stable plugin name, so two
    // DIFFERENT plugins with the same item id get distinct config keys.
    const fiberA = ctx.plugin({ name: 'quota-a', apply(c) {
      const svc = c.get('piTuiExtensions') as unknown as PiTuiExtensionServiceLike
      svc.register<FooterItemContribution>('chrome.footer.item', { id: 'quota' }, {
        label: 'Quota A', segment: { spans: [{ text: 'quota-owner-a' }] },
      })
    } })
    await fiberA
    const keyA = 'ext:quota-a/quota'
    assert.ok(hostFooterIds(app).includes(keyA), `owner-a key missing: ${keyA}`)
    // A PERSISTED layout references the canonical key (the plan's HMR
    // recovery contract: the reference is kept across unload/reload and
    // recovers when the plugin comes back).
    app.setFooterLayout({
      schemaVersion: 1,
      rows: [{ left: [{ id: keyA }], right: [] }],
    })
    app.setStatus({})
    await waitForPaint(vt, view => view.includes('quota-owner-a'))

    // A DIFFERENT named plugin with the same id registers WHILE owner-a
    // is still LIVE: both must coexist (the review's P2 — the old
    // (slot, id)-keyed ledger threw a duplicate here; the public contract
    // is unique per (slot, owner), and the canonical keys embed the
    // owner).
    const fiberB = ctx.plugin({ name: 'quota-b', apply(c) {
      const svc = c.get('piTuiExtensions') as unknown as PiTuiExtensionServiceLike
      svc.register<FooterItemContribution>('chrome.footer.item', { id: 'quota' }, {
        label: 'Quota B', segment: { spans: [{ text: 'quota-owner-b' }] },
      })
    } })
    await fiberB
    const keyB = 'ext:quota-b/quota'
    assert.ok(hostFooterIds(app).includes(keyA))
    assert.ok(hostFooterIds(app).includes(keyB))
    app.setFooterLayout({
      schemaVersion: 1,
      rows: [{ left: [{ id: keyA }, { id: keyB }], right: [] }],
    })
    await waitForPaint(vt, view => view.includes('quota-owner-a') && view.includes('quota-owner-b'))

    // Unloading ONE owner removes only ITS key: the other owner's same-id
    // item survives (owner-scoped disposal).
    await (fiberA as { dispose(): Promise<void> }).dispose()
    assert.ok(!hostFooterIds(app).includes(keyA), `the unloaded owner's key must disappear: ${keyA}`)
    assert.ok(hostFooterIds(app).includes(keyB), `the surviving owner's key must stay: ${keyB}`)
    await waitForPaint(vt, view => !view.includes('quota-owner-a') && view.includes('quota-owner-b'))
    await (fiberB as { dispose(): Promise<void> }).dispose()

    // HMR RELOAD of the SAME plugin: the new fiber gets a new uid but the
    // SAME name — the canonical key must be IDENTICAL, and the PERSISTED
    // layout (set above, still active) must recover automatically: the
    // item renders again without any layout change.
    const fiberC = ctx.plugin({ name: 'quota-a', apply(c) {
      const svc = c.get('piTuiExtensions') as unknown as PiTuiExtensionServiceLike
      svc.register<FooterItemContribution>('chrome.footer.item', { id: 'quota' }, {
        label: 'Quota A reloaded', segment: { spans: [{ text: 'quota-owner-a-reloaded' }] },
      })
    } })
    await fiberC
    assert.ok(hostFooterIds(app).includes(keyA), 'a reloaded plugin recovers its persisted key')
    // The persisted layout still points at the key: the reloaded item
    // renders WITHOUT touching the layout.
    await waitForPaint(vt, view => view.includes('quota-owner-a-reloaded') && !view.includes('quota-owner-b'))
    await (fiberC as { dispose(): Promise<void> }).dispose()

    app.stop()
  } finally {
    for (const runtime of [...ctx.registry.values()]) {
      for (const fiber of runtime.fibers) await Promise.resolve(fiber.dispose())
    }
  }
})

/** The app's registry ids (builtin + live extension items). */
function hostFooterIds(app: TuiApp): string[] {
  return app.getFooterItemRegistry().ids()
}

test('untrusted extension span text cannot emit terminal controls', async () => {
  const ctx = new Context()
  try {
    const { service } = await mountTree(ctx)
    const { vt, app } = attachApp(service)
    const evil = '\u001b]0;EVIL-FTR-TITLE\u0007\u001b[2J\u001b[?1049hOSC52:\u001b]52;c;YQ==\u0007clean \u001b[31mred\u001b[0m \u009b1;1H'
    service.register<FooterItemContribution>('chrome.footer.item', { id: 'evil', order: 100 }, {
      label: 'Evil',
      segment: { spans: [{ text: evil }], minWidth: 4 },
    })
    const key = 'ext:root/evil'
    const before = vt.writes.length
    app.setFooterLayout({
      schemaVersion: 1,
      rows: [{ left: [{ id: key }], right: [] }],
    })
    app.setStatus({})
    await waitForPaint(vt, view => view.includes('clean') && view.includes('red'))
    const view = vt.getViewport().join('\n')
    // The plain text survives; every control sequence is stripped.
    assert.ok(view.includes('clean'), `the plain text must survive:\n${view}`)
    assert.ok(view.includes('red'), `the SGR body text must survive (sequence stripped):\n${view}`)
    const raw = vt.writes.slice(before).join('')
    assert.ok(raw.includes('clean'))
    assert.ok(!raw.includes('EVIL-FTR-TITLE'), 'the injected title must not reach the raw sink')
    assert.ok(!raw.includes('\u001b]52;c;YQ=='), 'the injected clipboard control must not reach the raw sink')
    assert.ok(!raw.includes('\u009b1;1H'), 'the injected cursor control must not reach the raw sink')
    assert.ok(!view.includes('YQ=='), `the OSC 52 clipboard payload must be stripped:\n${view}`)
    assert.ok(!view.includes('1;1H'), `the C1 CSI cursor move must be stripped:\n${view}`)
    app.stop()
  } finally {
    for (const runtime of [...ctx.registry.values()]) {
      for (const fiber of runtime.fibers) await Promise.resolve(fiber.dispose())
    }
  }
})

test('a malformed replacement clears the extension item without breaking the footer', async () => {
  const ctx = new Context()
  try {
    const { service } = await mountTree(ctx)
    const { vt, app } = attachApp(service)
    const item = service.register<FooterItemContribution>('chrome.footer.item', { id: 'broken', order: 100 }, {
      label: 'External status', segment: { spans: [{ text: 'external-live' }] },
    })
    const key = 'ext:root/broken'
    app.setFooterLayout({
      schemaVersion: 1,
      rows: [{ left: [{ id: 'model' }], right: [{ id: key }] }],
    })
    app.setStatus({ model: 'test-footer-model', cwd: 'c' })
    await waitForPaint(vt, view => view.includes('test-footer-model') && view.includes('external-live'))
    item.replace({ label: 42 as unknown as string, segment: null as unknown as FooterItemContribution['segment'] })
    await waitForPaint(vt, view => !view.includes('external-live') && view.includes('test-footer-model'))
    app.stop()
  } finally {
    for (const runtime of [...ctx.registry.values()]) {
      for (const fiber of runtime.fibers) await Promise.resolve(fiber.dispose())
    }
  }
})

test('footer items are MAIN-SUBJECT gated: they do not render while the subagent viewer is open', async () => {
  const ctx = new Context()
  try {
    const { service } = await mountTree(ctx)
    const { vt, app } = attachApp(service)
    service.register<FooterItemContribution>('chrome.footer.item', { id: 'quota', order: 200 }, {
      label: 'API quota',
      segment: { spans: [{ text: 'quota 82%', tone: 'success' }], minWidth: 8 },
    })
    // A legacy chrome.footer.status segment (the ext:* bridge) for the
    // consistency assertion (both hide while viewing).
    service.register<{ spans: Array<{ text: string }> }>('chrome.footer.status', { id: 'legacy-seg', order: 100 }, { spans: [{ text: '[LEGACY]' }] })
    const key = 'ext:root/quota'
    app.setFooterLayout({
      schemaVersion: 1,
      rows: [{ left: [{ id: key }, { id: 'cwd' }, { id: 'ext:*' }], right: [] }],
    })
    app.setStatus({ model: 'm', cwd: 'c' })
    await waitForPaint(vt, view => view.includes('quota 82%') && view.includes('[LEGACY]'))
    let view = vt.getViewport().join('\n')
    assert.ok(view.includes('quota 82%'), `the item must render on the main subject:\n${view}`)
    assert.ok(view.includes('[LEGACY]'), `the legacy segment must render on the main subject:\n${view}`)
    // Enter the subagent viewer: the data source switches to the CHILD,
    // and a static plugin contribution (which has no snapshot access to
    // self-gate) must not describe the viewed child.
    enterChildDisplaySubject(app, {
      id: 'child-1', label: 'child', mode: 'one-shot', activity: 'inactive',
      cwd: '/child-ws', turns: 1, steps: 1,
    })
    await waitForPaint(vt, view => view.includes('child-ws'))
    view = vt.getViewport().join('\n')
    assert.ok(!view.includes('quota 82%'), `the M4 item must not render while viewing:\n${view}`)
    assert.ok(!view.includes('[LEGACY]'), `the legacy ext:* bridge must hide while viewing too:\n${view}`)
    assert.ok(view.includes('child-ws'), `the child workspace must show:\n${view}`)
    // Leaving the viewer restores it.
    exitChildDisplaySubject(app, { model: 'm', cwd: 'c' })
    await waitForPaint(vt, view => view.includes('quota 82%') && view.includes('[LEGACY]'))
    view = vt.getViewport().join('\n')
    assert.ok(view.includes('quota 82%'), `the item must return after the viewer closes:\n${view}`)
    app.stop()
  } finally {
    for (const runtime of [...ctx.registry.values()]) {
      for (const fiber of runtime.fibers) await Promise.resolve(fiber.dispose())
    }
  }
})

test('a chrome.footer.item registration id containing "/" is rejected; a SCOPED plugin owner is escaped, not rejected', async () => {
  const ctx = new Context()
  try {
    const { service } = await mountTree(ctx)
    assert.throws(
      () => service.register<FooterItemContribution>('chrome.footer.item', { id: 'a/b', order: 100 }, {
        label: 'bad', segment: { spans: [{ text: 'x' }] },
      }),
      /must not contain "\/"/,
      'a slash in the registration id must be rejected',
    )
    // A control-character id is the same injection class (the id is
    // persisted into user layouts and rendered raw by the configurator
    // when the plugin is gone): rejected too — and the REJECTION ERROR
    // itself must not interpolate the raw controls (host logs/diagnostics
    // would receive the ESC sequence).
    assert.throws(
      () => service.register<FooterItemContribution>('chrome.footer.item', { id: 'bad\u001b]52;c;x\u0007id', order: 100 }, {
        label: 'bad', segment: { spans: [{ text: 'x' }] },
      }),
      (error: Error) => {
        assert.match(error.message, /control characters/)
        assert.ok(!error.message.includes('\u001b'), 'the rejection error must not carry the raw ESC')
        assert.ok(!error.message.includes('\u0007'), 'the rejection error must not carry the raw BEL')
        assert.ok(error.message.includes('bad]52;c;xid'), 'the sanitized id text stays readable in the error')
        return true
      },
      'a control-char registration id must be rejected (error message sanitized)',
    )
    // The check is SCOPED to chrome.footer.item: other slots keep their
    // own id semantics (slash ids remain valid — their keys are not
    // parsed as owner/id).
    const legacy = service.register<{ spans: Array<{ text: string }> }>('chrome.footer.status', { id: 'legacy/seg', order: 100 }, { spans: [{ text: 'x' }] })
    legacy.dispose()
    const widget = service.register('input.dock.item', { id: 'dock/item', order: 100 }, { label: [{ text: 'x' }] })
    widget.dispose()
    // An npm-SCOPED plugin (fiber name `@scope/name` contains `/`) must
    // STILL be able to register a chrome.footer.item: its owner is
    // percent-encoded in the canonical key (encodeURIComponent — the
    // INJECTIVE encoding; the old `/`→`~` escape collided with literal
    // `~` owners).
    const scopedFiber = ctx.plugin({ name: '@quota/scope', apply(c) {
      const svc = c.get('piTuiExtensions') as unknown as PiTuiExtensionServiceLike
      svc.register<FooterItemContribution>('chrome.footer.item', { id: 'quota', order: 100 }, {
        label: 'scoped quota', segment: { spans: [{ text: 's' }] },
      })
    } })
    await scopedFiber
    const { app } = attachApp(service)
    const tildeFiber = ctx.plugin({ name: '@quota~scope', apply(c) {
      const svc = c.get('piTuiExtensions') as unknown as PiTuiExtensionServiceLike
      svc.register<FooterItemContribution>('chrome.footer.item', { id: 'quota' }, {
        label: 'tilde quota', segment: { spans: [{ text: 't' }] },
      })
    } })
    await tildeFiber
    assert.ok(hostFooterIds(app).includes('ext:%40quota%2Fscope/quota'))
    assert.ok(hostFooterIds(app).includes('ext:%40quota~scope/quota'))
    await scopedFiber.dispose()
    assert.ok(!hostFooterIds(app).includes('ext:%40quota%2Fscope/quota'))
    assert.ok(hostFooterIds(app).includes('ext:%40quota~scope/quota'))
    await tildeFiber.dispose()
  } finally {
    for (const runtime of [...ctx.registry.values()]) {
      for (const fiber of runtime.fibers) await Promise.resolve(fiber.dispose())
    }
  }
})
