/**
 * Pure assembly admission for the main-state companion-panel relay. The
 * capability is injected only into a main Client surface; companion-mode
 * surfaces never receive it.
 * @module @xmoon76/dsh-pi-tui/app/bootstrap/companion-panel-assembly
 */

import type { RemoteApplicationOverride } from '../application-runtime.ts'

export function companionPanelSurfaceOptions(
  override: Pick<RemoteApplicationOverride, 'companionPanel'>,
  companionMode: boolean,
): { readonly companionPanel?: NonNullable<RemoteApplicationOverride['companionPanel']> } {
  return !companionMode && override.companionPanel !== undefined
    ? { companionPanel: override.companionPanel }
    : {}
}
