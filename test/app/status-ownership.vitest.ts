/** Legacy status merge and explicit subject-owned reset. The mounted
 * Runner retirement integration proves the actual generation wiring.
 */
import assert from 'node:assert/strict'
import { test } from 'vitest'
import { TuiApp } from '../../src/tui-app.ts'
import { StatusStore } from '../../src/domain/status/store.ts'
import { createSurfaceRuntime } from '../../src/app/surface/runtime.ts'
import { createPluginManagerWorkspacePanel } from '../../src/tui/plugin-manager/workspace.ts'
import { VirtualTerminal } from '../support/virtual-terminal.ts'
import type { AccessStatus } from '../../src/domain/status/types.ts'

process.env.NO_COLOR = ''
process.env.FORCE_COLOR = ''

/** A mounted app over a caller-owned store (the production shape). */
function mountedStore(): { app: TuiApp; store: StatusStore; dispose: () => void } {
  const store = new StatusStore()
  const vt = new VirtualTerminal(80, 24)
  const app = new TuiApp(vt, { onSubmit: () => {}, onExit: () => {} }, { statusStore: store })
  app.start()
  return {
    app,
    store,
    dispose: () => { if (!app.isDisposed()) app.dispose() },
  }
}

/** The null terminal notification presentation (the terminal sequences are
 *  asserted by the notification suites; these fixtures exercise the surface
 *  aggregate without a real terminal). */
const nullPresentation = {
  handleFocusReport: () => {},
  markFocused: () => {},
  focusState: () => 'focused' as const,
  notify: () => {},
  enableFocusReporting: () => {},
  disableFocusReporting: () => {},
}

/** The real surface owner over a null notification sink (cheap, no mount). */
function surfaceOwner() {
  return  createSurfaceRuntime({
    tuiVersion: '0.0.0-test',
    notificationPresentation: nullPresentation,
    notificationMode: undefined,
    notificationMethod: undefined,
    terminalProgress: undefined,
    mainProgressAuthority: 'local-events',
    createPluginManagerPanel: createPluginManagerWorkspacePanel,
  })
}

const access = (store: StatusStore): AccessStatus => store.snapshot().access

test('an unrelated legacy refresh never clears the projection-owned preset', () => {
  const { app, store, dispose } = mountedStore()
  try {
    // The semantic owner commits the projection value (the status-runtime path).
    store.update({ access: { permissionPreset: { id: 'workspace-write', label: 'workspace-write', matched: true } } })
    assert.equal(access(store).permissionPreset?.id, 'workspace-write')

    // An unrelated legacy refresh (workspace/usage only, no legacy permission).
    app.setStatus({ model: 'm', cwd: '/tmp/legacy-refresh', branch: '', turns: 3, steps: 7 })

    assert.equal(access(store).permissionPreset?.id, 'workspace-write',
      'the legacy writer expressed no opinion on permissionPreset — the projection value survives')
    assert.equal(store.snapshot().workspace.cwd, '/tmp/legacy-refresh',
      'the legacy-owned sections did update')
  } finally {
    dispose()
  }
})

test('the real surface owner reset is the explicit clear', () => {
  const surface = surfaceOwner()
  try {
    surface.status.update({
      access: {
        permissionPreset: { id: 'read-only', label: 'read-only', matched: true },
        approval: { policy: 'never' },
      },
      composition: { model: { provider: 'p', id: 'm', displayName: 'm' } },
    })
    assert.equal(access(surface.status).permissionPreset?.id, 'read-only')

    // The session-lifecycle owner's explicit reset (a generation bump).
    surface.resetSubjectStatus()

    assert.equal(access(surface.status).permissionPreset, undefined,
      'the subject reset retires the permission preset')
    assert.equal(access(surface.status).approval, undefined,
      'the subject reset retires the independent approval fact too')
    assert.deepEqual(surface.status.snapshot().composition, {},
      'the subject reset retires the composition section')
  } finally {
    surface.dispose()
  }
})

test('a legacy value still projects when a Direct composition supplies one', () => {
  const { app, store, dispose } = mountedStore()
  try {
    app.setStatus({ model: 'm', cwd: '/tmp/direct', branch: '', turns: 0, steps: 0, permission: 'danger-full-access' })
    assert.equal(access(store).permissionPreset?.id, 'danger-full-access',
      'a PRESENT legacy value projects (the Direct compatibility path)')
    assert.equal(access(store).permissionPreset?.matched, true)
  } finally {
    dispose()
  }
})
