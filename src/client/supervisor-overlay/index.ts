/**
 * Controlled internal supervisor-overlay entry point. It exports only the
 * narrow, versioned schema and read-only projection/verification seams shared
 * with the supervisor launcher and future producer integration.
 *
 * @module @xmoon76/dsh-pi-tui/supervisor-overlay
 */

export {
  MANAGED_FAST_RETRY_HINT,
  MAX_MANAGED_SUPERVISOR_OVERLAY_BYTES,
  SUPERVISOR_OVERLAY_NAMESPACE_SEGMENTS,
  SUPERVISOR_OVERLAY_SCHEMA_VERSION,
  hasManagedOverlayNamespace,
  inspectManagedSupervisorOverlayFile,
  isManagedOverlayFilename,
  isSafeManagedOverlayPath,
  managedOverlayFilename,
  serializeCanonicalManagedOverlay,
  type ManagedOverlayFileInspection,
  type ManagedSupervisorOverlayEntry,
} from './schema.ts'
export {
  computeSupervisorOverlayProjection,
  verifyManagedSupervisorOverlayFile,
  type ComputeSupervisorOverlayProjectionInput,
  type EligibleSupervisorOverlayProjection,
  type IneligibleSupervisorOverlayProjection,
  type ManagedSupervisorOverlayVerificationFailureReason,
  type ManagedSupervisorOverlayVerificationResult,
  type SupervisorOverlayProjection,
  type SupervisorOverlayProjectionIneligibleReason,
  type VerifyManagedSupervisorOverlayFileInput,
} from './projection.ts'
