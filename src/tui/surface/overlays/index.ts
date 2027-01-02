/**
 * Hosted overlay/picker hosts migrated from the TuiApp facade (Phase 1A).
 * The TuiApp composition root composes these hosts and keeps thin public
 * delegates; surfaces never import the facade.
 * @module @xmoon76/dsh-pi-tui/tui/surface/overlays
 */

export { ActionCardsHost } from './action-cards-host.ts'
export type { ActionCardsHostDeps } from './action-cards-host.ts'
export { SessionHubOverlayHost } from './session-hub-host.ts'
export type { SessionHubOverlayHostDeps, SessionHubOverlayRecord } from './session-hub-host.ts'
export { DockOverlaysHost } from './dock-overlays-host.ts'
export type {
  DeliveredFilesOverlayProbe,
  DeliveredFilesPanelProbe,
  DockOverlaysHostDeps,
  WorktreeDockPaint,
} from './dock-overlays-host.ts'
export { PickersHost } from './pickers-host.ts'
export type { PickersHostDeps } from './pickers-host.ts'
export { WorkspaceLaunchers } from './workspace-launchers.ts'
export type { WorkspaceLaunchersDeps } from './workspace-launchers.ts'
export { MediaViewersHost } from './media-viewers-host.ts'
export type { MediaViewersHostDeps } from './media-viewers-host.ts'
export type { ActionCardOverlayInitial } from '../../commands/action-cards.ts'
export type { DeliveredFilesOpenIntent } from '../../deliverables/delivered-files-panel.ts'
export type { TeamDisableConfirmationRequest } from '../../pickers/team-disable-confirmation.ts'
export type { SettingsWorkspaceSource } from '../../panels/settings-workspace-panel.ts'
