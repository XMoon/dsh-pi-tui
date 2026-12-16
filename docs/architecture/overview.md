# Architecture: ownership and dependency direction

This document owns the long-lived module-ownership zones, canonical layers, dependency direction, and source-placement policy. Code, architecture tests, and gates are the authority for current implementation details.

## Ownership map

Every production module belongs to one owner layer.

| Zone | Owner role |
| --- | --- |
| `src/domain/**` | Pure domain models, projections, transcript folding, and display-safety rules. No I/O, no Host services, no renderer imports. |
| `src/runtime/**` | Semantic ports, local/remote adapters, transport, process lifecycle, diagnostics, and failure/cancellation primitives. |
| `src/app/**` | Application lifecycle, orchestration, currentness/generation fences, owner composition, and Host/Client runtime wiring. |
| `src/tui/**` | Mounted TUI surface (`TuiApp`), overlays, keybindings, transcript presentation, theme/tokens, and PiTUI components. |
| `src/client/**` | Client entry, CLI dispatch, daemon launcher/control, and program resume. |
| `src/tui/tsp/**` | Experimental Tern Surface Protocol (TSP) renderer adapter and native presenters. |
| `src/extension/**` | Extension host/client boundary adapters and public extension API surface. |
| `packages/pi-tui/**` | Vendored `pi-tui` terminal UI fork (physical focus, terminal rendering, low-level primitives). |

## Canonical layers

Use the [ownership map](#ownership-map) above to choose the owning layer. Do not recreate retired mixed directories or parallel root feature trees; group sub-modules under their owning layer by feature noun.

## Dependency direction

Load-bearing rules (enforced by `test/architecture/**`):
- `domain` depends on nothing outside `domain` and pure utilities.
- `runtime` defines semantic ports and adapters; it never imports `tui` or `app` composition.
- `app` orchestrates `domain`, `runtime`, and surface mounts; semantic/adapter layers never depend on `app`.
- `tui` consumes semantic ports and application callbacks; it never imports Host service objects, Cordis Context, or raw persistence.
- Client-local state never reaches Host business services directly — all cross-process facts travel through typed semantic ports.
- `src/tui/transcript/**` must not import renderer mechanics (`tui-transcript-imports-renderer-mechanics` gate).

## Composition zone

Composition roots (`src/app/host/**`, `src/app/remote-process/**`, `src/app/bootstrap/**`, `src/client/**`) wire prerequisites, resolve Host services, construct and connect owners, mount the surface, and own top-level fatal handlers. Helpers may select adapters but never read Host services on their own.

## Mounted surface ownership

The surface mount builds the mounted `TuiApp` slot, wires sub-owners together, and owns cross-sub-owner disposal ordering. Independent surface lifetimes live in application-level owners beside it (notifications, extensions, Plugin Manager, workspace screen leases).

## TUI and transcript authority

- `TuiApp` is an implementation detail, not a semantic authority and not a public API. Extensions and external consumers target the public extension contract (`docs/extensions/`), never raw `TuiApp` or vendored `pi-tui` internals.
- There is ONE transcript semantic authority: `src/domain/transcript/**` owns durable transcript folding and semantics; `src/tui/transcript/**` owns Client-local display disclosure and presentation projection (see [transcript.md](./transcript.md)).

## Daemon Host and Client

Remote adapters implement the transport-neutral semantic contracts defined in `src/runtime/**`. Locality, semantic-port ownership, currentness/generation fences, and the Daemon Host/Client contract are owned by [host-client.md](./host-client.md). OS supervision and daemon CLI are owned by [host-daemon.md](./host-daemon.md); the local ACP v1 front door is owned by [host-acp.md](./host-acp.md).

## Extension locality

Host vs. Client extension locality, composition owners, and wire rules live in [host-client.md](./host-client.md); the extension-facing API tiers live in [../extensions/tiers.md](../extensions/tiers.md).

## Source placement and the root ledger

- Stray top-level scripts or unowned root modules (`*.ts`, `*.mts`, `*.cts`) outside the approved root ledger are forbidden.
- Growing the root entry set requires an explicit Owner-approved contract amendment plus the corresponding ledger/gate update, never an ordinary refactor.
