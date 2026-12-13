import assert from 'node:assert/strict'
import { test } from 'vitest'
import { TuiApp } from '../../src/tui-app.ts'
import type { RemoteApplicationOverride } from '../../src/app/application-runtime.ts'
import { waitFor } from '../support/remote-application-fixture.ts'
import { testLifecycle } from '../support/temp-lifecycle.ts'
import { wireNodes } from '../support/tsp-picker-wire.ts'
import { mountRemoteRunner, type RemoteRunnerFixture } from '../support/runner-remote-presentation-fixture.ts'

// --- M6 compatible-cross-build client UX -----------------------------------

const COMPATIBLE_OTHER_BUILD_NOTICE =
  'Connected to a compatible Host with a different PiTui build. To use the installed Host build, run `daemon restart` when work is idle.'

/** A counting daemon-administration port: a pure connection notice must never
 *  invoke a Host management verb. */
function countingDaemonAdmin(): {
  readonly port: NonNullable<RemoteApplicationOverride['profileDaemonAdmin']>
  readonly calls: string[]
} {
  const calls: string[] = []
  return {
    calls,
    port: {
      profile: 'pi-tui',
      platform: process.platform,
      async run(intent) {
        calls.push(intent.verb)
        return { code: 0, stdout: '', stderr: '' }
      },
    },
  }
}

/** The visible viewport with line wraps normalized to single spaces. */
function viewportText(fixture: RemoteRunnerFixture): string {
  return fixture.vt.getViewport().join(' ').replace(/\s+/gu, ' ')
}

test('M6 compatible cross-build: the initial PiTui surface shows ONE info notice and never touches Host management', { timeout: 120_000 }, async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const admin = countingDaemonAdmin()
  const fixture = await mountRemoteRunner(life, {
    profileDaemonAdmin: admin.port,
    startupSettlement: {
      surfaceReady: () => {},
      surfaceFailed: () => {},
      authenticatedBuilds: {
        clientBuildId: 'client-build-a',
        hostBuildId: 'host-build-b',
        initialSurface: true,
      },
    },
  })
  try {
    await waitFor('compatible-build info notice', () => viewportText(fixture).includes(COMPATIBLE_OTHER_BUILD_NOTICE), 20_000)
    const app = fixture.runnerApp() as unknown as { notifyTextForTest(): string }
    assert.equal(app.notifyTextForTest(), COMPATIBLE_OTHER_BUILD_NOTICE, 'the ONE existing notify slot carries the fixed text')
    const wide = fixture.vt.getViewport().join('\n')
    assert.match(wide, /ℹ Connected to a compatible Host/u, 'the notice paints in the existing info role')
    assert.doesNotMatch(wide, /✗ Connected to a compatible Host/u, 'it is never an error notice')
    // Narrow 72x24 keeps the same non-blocking notice readable.
    fixture.vt.resize(72, 24)
    await waitFor('narrow compatible-build repaint', () => viewportText(fixture).includes(COMPATIBLE_OTHER_BUILD_NOTICE), 20_000)
    assert.deepEqual(admin.calls, [], 'a pure connection notice never invokes a Host management verb')
  } finally {
    await fixture.dispose()
  }
})

test('M6 compatible cross-build: the TSP Dock shows the same info notice and never touches Host management', { timeout: 120_000 }, async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const admin = countingDaemonAdmin()
  const fixture = await mountRemoteRunner(life, {
    renderer: 'tsp',
    profileDaemonAdmin: admin.port,
    startupSettlement: {
      surfaceReady: () => {},
      surfaceFailed: () => {},
      authenticatedBuilds: {
        clientBuildId: 'client-build-a',
        hostBuildId: 'host-build-b',
        initialSurface: true,
      },
    },
  })
  try {
    const pane = fixture.pane
    assert.ok(pane, 'the Remote TSP pane must be mounted')
    await waitFor('TSP dock compatible-build notice',
      () => wireNodes(pane).some(node => node.p.text === COMPATIBLE_OTHER_BUILD_NOTICE), 20_000)
    const notices = wireNodes(pane).filter(node => node.k === 'text' && String(node.p.text ?? '') === COMPATIBLE_OTHER_BUILD_NOTICE)
    assert.equal(notices.length, 1, 'the existing dock notice queue carries the message exactly once')
    assert.deepEqual(admin.calls, [], 'a pure connection notice never invokes a Host management verb')
  } finally {
    await fixture.dispose()
  }
})

test('M6 compatible cross-build: the same build keeps the surface quiet', { timeout: 120_000 }, async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const fixture = await mountRemoteRunner(life, {
    // A real resume failure is emitted AFTER the compatibility slot, so this
    // proves the startup reached the notice stage without painting it.
    resumeSessionId: 'missing-compatible-same-build',
    startupSettlement: {
      surfaceReady: () => {},
      surfaceFailed: () => {},
      authenticatedBuilds: {
        clientBuildId: 'same-build-id',
        hostBuildId: 'same-build-id',
        initialSurface: true,
      },
    },
  })
  try {
    await waitFor('the real resume error notice', () => fixture.vt.getViewport().join('\n').includes('could not be resumed'), 20_000)
    const app = fixture.runnerApp() as unknown as { notifyTextForTest(): string }
    assert.match(app.notifyTextForTest(), /could not be resumed/u)
    assert.ok(!fixture.vt.writes.join('').includes(COMPATIBLE_OTHER_BUILD_NOTICE),
      'a same-build connection never paints the compatible-build notice')
  } finally {
    await fixture.dispose()
  }
})

test('M6 compatible cross-build: absent identity facts keep the surface quiet', { timeout: 120_000 }, async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const fixture = await mountRemoteRunner(life, {
    resumeSessionId: 'missing-compatible-no-facts',
  })
  try {
    await waitFor('the real resume error notice', () => fixture.vt.getViewport().join('\n').includes('could not be resumed'), 20_000)
    const app = fixture.runnerApp() as unknown as { notifyTextForTest(): string }
    assert.match(app.notifyTextForTest(), /could not be resumed/u)
    assert.ok(!fixture.vt.writes.join('').includes(COMPATIBLE_OTHER_BUILD_NOTICE),
      'a composition without the authenticated pair never paints the compatible-build notice')
  } finally {
    await fixture.dispose()
  }
})

test('M6 compatible cross-build: an HMR replacement Surface does not repeat the notice', { timeout: 120_000 }, async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const fixture = await mountRemoteRunner(life, {
    resumeSessionId: 'missing-compatible-hmr',
    startupSettlement: {
      surfaceReady: () => {},
      surfaceFailed: () => {},
      authenticatedBuilds: {
        clientBuildId: 'client-build-a',
        hostBuildId: 'host-build-b',
        initialSurface: false,
      },
    },
  })
  try {
    await waitFor('the real resume error notice', () => fixture.vt.getViewport().join('\n').includes('could not be resumed'), 20_000)
    assert.ok(!fixture.vt.writes.join('').includes(COMPATIBLE_OTHER_BUILD_NOTICE),
      'only the initial physical Surface mount may project the notice')
  } finally {
    await fixture.dispose()
  }
})

test('M6 compatible cross-build: a real startup resume failure keeps priority over the info notice', { timeout: 120_000 }, async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  const fixture = await mountRemoteRunner(life, {
    resumeSessionId: 'missing-compatible-priority',
    startupSettlement: {
      surfaceReady: () => {},
      surfaceFailed: () => {},
      authenticatedBuilds: {
        clientBuildId: 'client-build-a',
        hostBuildId: 'host-build-b',
        initialSurface: true,
      },
    },
  })
  try {
    await waitFor('the real resume error notice', () => fixture.vt.getViewport().join('\n').includes('could not be resumed'), 20_000)
    const app = fixture.runnerApp() as unknown as { notifyTextForTest(): string }
    assert.match(app.notifyTextForTest(), /could not be resumed/u,
      'the later real startup error owns the visible notify line')
    assert.match(fixture.vt.getViewport().join('\n'), /✗ session missing-compatible-priority could not be resumed/u,
      'the error paints in the error role')
  } finally {
    await fixture.dispose()
  }
})

test('M6 compatible cross-build: a startup Session Browser refusal keeps priority over the info notice', { timeout: 120_000 }, async (t) => {
  const life = testLifecycle({ after: t.onTestFinished })
  // A real PiTui fullscreen-lease refusal: the Workspace opener throws
  // synchronously, exactly like a blocking modal / foreign workspace owning
  // the one fullscreen lease, so the CLI startup Browser admission returns a
  // real error result.
  const originalOpenWorkspace = TuiApp.prototype.openSessionWorkspace
  TuiApp.prototype.openSessionWorkspace = function patchedOpenSessionWorkspace(): never {
    throw new Error('a blocking workspace owns the surface')
  }
  life.defer(() => { TuiApp.prototype.openSessionWorkspace = originalOpenWorkspace })
  const fixture = await mountRemoteRunner(life, {
    sessionLaunch: { kind: 'browse' },
    startupSettlement: {
      surfaceReady: () => {},
      surfaceFailed: () => {},
      authenticatedBuilds: {
        clientBuildId: 'client-build-a',
        hostBuildId: 'host-build-b',
        initialSurface: true,
      },
    },
  })
  try {
    await waitFor('the startup browser refusal notice',
      () => fixture.vt.getViewport().join('\n').includes('session browser unavailable'), 20_000)
    const app = fixture.runnerApp() as unknown as { notifyTextForTest(): string }
    assert.match(app.notifyTextForTest(), /session browser unavailable: session workspace unavailable: a blocking workspace owns the surface/u,
      'the browser refusal remains the visible single notify line')
    assert.doesNotMatch(app.notifyTextForTest(), /compatible Host with a different PiTui build/u,
      'the compatible-build info must be emitted before the browser refusal, not after it')
    assert.match(fixture.vt.getViewport().join('\n'), /✗ session browser unavailable: session workspace unavailable/u,
      'the refusal paints in the error role')
  } finally {
    await fixture.dispose()
  }
})
