/**
 * Compatibility re-export of the shared ExtensionView validator now owned by
 * `domain/extension-view/validator.ts`.
 * @module @xmoon76/dsh-pi-tui/extension/view-validator
 */

export {
  MAX_EXTENSION_VIEW_BYTES,
  MAX_EXTENSION_VIEW_DEPTH,
  MAX_EXTENSION_VIEW_NODES,
  validateExtensionView,
  type ExtensionViewValidationResult,
} from '../../domain/extension-view/validator.ts'
