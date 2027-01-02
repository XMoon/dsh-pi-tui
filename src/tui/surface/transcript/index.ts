/**
 * Transcript rendering surface (Phase 2A): pure message and tool-body
 * renderers migrated out of the TuiApp facade. The facade composes them
 * through the narrow TranscriptRendererHost contract and keeps thin public
 * delegates; surfaces never import the facade.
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
export type { VisualAssistantBody } from '../../components/transcript/visual-assistant-body.ts'
