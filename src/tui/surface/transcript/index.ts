/**
 * Transcript rendering surface (Phases 2A + 2B + 2C): pure message and
 * tool-body renderers plus the disclosure store, projection controller,
 * viewport anchor controller, and search controller migrated out of the
 * TuiApp facade. The facade composes them through narrow host contracts and
 * keeps only thin public delegates; surfaces never import the facade.
 * @module @xmoon76/dsh-pi-tui/tui/surface/transcript
 */

export { TranscriptMessageRenderer } from './message-renderer.ts'
export type {
  TranscriptImageOccurrenceCapture,
  TranscriptKeybindings,
  TranscriptMessageRenderState,
  TranscriptRendererHost,
  TranscriptSubCallHits,
  TranscriptVisualBodyRecord,
  TranscriptWorkflowHits,
} from './message-renderer.ts'
export { TranscriptToolBodyRenderer } from './tool-body-renderer.ts'
export type { ToolBodyMessageRenderer } from './tool-body-renderer.ts'
export { TranscriptDisclosureStore } from './disclosure-store.ts'
export type {
  TranscriptDisclosureHost,
  TranscriptPlanInspectionSnapshot,
} from './disclosure-store.ts'
export { TranscriptProjectionController } from './projection-controller.ts'
export type {
  TranscriptProjectionHost,
  TranscriptWindowSnapshot,
} from './projection-controller.ts'
export { TranscriptViewportAnchorController } from './viewport-anchor.ts'
export type { TranscriptViewportAnchorHost } from './viewport-anchor.ts'
export { TranscriptSearchController } from './search-controller.ts'
export type { TranscriptSearchHost } from './search-controller.ts'
export type {
  FullSearchSourceNotice,
  TranscriptSearchCoverage,
  TranscriptSearchScope,
} from '../../interaction/transcript-search.ts'
export type { VisualAssistantBody } from '../../components/transcript/visual-assistant-body.ts'
export type { ImageThumbnailTheme } from '../../components/media/image-thumbnail.ts'
