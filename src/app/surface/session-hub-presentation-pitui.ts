/**
 * The PiTui Session Hub presentation adapter (PR4).
 *
 * Pure delegation over the mounted `TuiApp`: the app owns the overlay, its
 * physical lease and layout; this adapter keeps no state and no cached rows.
 *
 * @module @xmoon76/dsh-pi-tui/app/surface/session-hub-presentation-pitui
 */

import type { TuiApp } from '../../tui-app.ts'
import type { SessionHubPresentationPort } from './session-hub-presentation-port.ts'

export function pituiSessionHubPresentation(app: TuiApp): SessionHubPresentationPort {
  return {
    openSessionHub: options => app.openSessionHub(options),
  }
}
