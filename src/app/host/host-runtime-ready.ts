/**
 * Shared readiness service key published by the root-owned PiTui Host Runtime.
 *
 * Kept as a zero-dependency leaf so the Host readiness audit can reference the
 * key without statically pulling business modules or the legacy config carrier.
 *
 * @module @xmoon76/dsh-pi-tui/app/host/host-runtime-ready
 */

/** Data-free readiness gate published after the whole built-in runtime is live. */
export const PI_TUI_HOST_READY_SERVICE = 'piTuiHostReady'
