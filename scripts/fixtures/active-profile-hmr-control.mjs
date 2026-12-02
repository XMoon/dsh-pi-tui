/**
 * Minimal test-only independent control plugin for active-profile HMR
 * qualification (`active-profile-host-upgrade.vitest.ts`).
 *
 * Mounted as a user-patch entry inside the isolated test profile so the
 * qualification test can prove DSH's natural file watcher and config reload
 * still replace independent plugins while the root-owned PiTui Host Runtime
 * remains mounted. Never shipped in the published package.
 */

import { appendFileSync } from 'node:fs'

export const name = 'active-profile-hmr-control'
export const version = 'v1'

function record(event) {
  const logPath = process.env.C1_HMR_CONTROL_LOG
  if (typeof logPath !== 'string' || logPath === '') return
  appendFileSync(logPath, `${JSON.stringify({ ts: Date.now(), ...event })}\n`, { mode: 0o600 })
}

export function apply(ctx, config) {
  const marker = typeof config?.marker === 'string' ? config.marker : 'initial'
  const fiberUid = ctx.fiber?.uid ?? null
  record({ kind: 'control-start', version, marker, fiberUid })
  ctx.effect(() => () => {
    record({ kind: 'control-dispose', version, marker, fiberUid })
  }, 'active-profile-hmr-control-dispose')
}
