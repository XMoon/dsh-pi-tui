/**
 * Legacy Split Host TUI config compatibility carrier:
 * `@xmoon76/dsh-pi-tui/host-runtime` (`split-host-pi-tui-runtime`).
 *
 * Retained ONLY for installed profile compatibility, cold-start admission,
 * legacy preference migration reads, and hiding its retired auto-generated
 * Settings page. The actual private Host Runtime is owned by
 * `src/app/host/pi-tui-host-runtime-owner.ts` on the official Host root
 * Context; this Loader row owns no private Typert contribution, no business
 * services, and no root business teardown authority.
 *
 * @module @xmoon76/dsh-pi-tui/app/host/pi-tui-host-runtime
 */

import type { Context } from '@deepseek-ai/cordis'
import { Config as TuiConfig, type Config as TuiConfigValue } from '../config/schema.ts'

export { PI_TUI_HOST_READY_SERVICE } from './host-runtime-ready.ts'

/** Stable Cordis plugin name (the Loader row id in the Host-only overlay). */
export const name = 'pi-tui-host-runtime'

/** The legacy Split Host TUI settings schema. It is kept ONLY for installed
 * profile compatibility and as a migration source: the runtime reads the
 * canonical `piTuiPreferences` service, and this row's auto-generated page is
 * hidden so users cannot edit a namespace that no longer drives behavior. */
export const Config = TuiConfig

/**
 * Mount the legacy Split Host config carrier. It hides its retired
 * auto-generated Settings page and performs no private Host business work.
 */
export function apply(ctx: Context, _config: TuiConfigValue): void {
  // The retired Split row keeps a schema for installed profiles, but its
  // auto-generated Settings page is hidden: runtime behavior reads the
  // canonical row, and two editable TUI pages would present one stale copy.
  ctx.inject(['settings'], child => {
    child.effect(() => child.settings.configure({ auto: false }, ctx.fiber))
  })
}
