# Tern Surface Protocol (TSP) integration

This is the entry point for the experimental Tern Surface Protocol (TSP) renderer in `dsh-pi-tui`. The runtime/ownership contract lives in [foundation.md](./foundation.md); native surface contracts live in [surfaces.md](./surfaces.md). Source code lives in `src/tui/tsp/**`.

## Product boundary

- **Experimental & lazy**: TSP is an opt-in experimental renderer with no public default flip. Default TUI environments never import or load the TSP SDK.
- **One business authority**: `dsh-pi-tui` remains the sole owner of transcript folding, session projection, Host semantic ports, and command registration. TSP is a rendering adapter — never a second UI application, second input iterator, or second business authority.
- **Closed-source client boundary**: Node-side tests prove emitted TSP payloads are well-formed and free of raw terminal control bytes; they do **not** prove how a specific closed-source Tern GUI binary renders them (see evidence tiers in [foundation.md](./foundation.md)).

## One projection chain

- `src/tui/transcript/structure.ts` is the sole Work/Context/standalone segmentation authority; the TSP mapper consumes its blocks and **never** re-groups rows.
- **Native card disclosure**: Shared renderer-local manual disclosure owner; malformed envelopes keep their error note and never coerce into normal cards.
- **Native Workflow disclosure**: Terminal facts come strictly from official `tool-workflow/*` events via `WorkflowProjection` — a step/turn/idle fact never settles a workflow run.
- **Welcome empty state**: Single blank authority (`SessionReader.blank`) with one Quiet Composer (one input, one cursor, one draft owner).

## Reading, Find & Session semantic search

- **Client-local Find**: Native reading surfaces respect source-scoped disclosure and never leak unloaded pages or claim Find-origin authority not exposed by the SDK.
- **Session semantic search**: Read-only view over the single application search authority; `hasMore` and result scopes belong strictly to the active query subject and are never lent across subjects.

## Capability admission & verification

- Command/surface capabilities register through the canonical command registry (`registerTuiCommands`), never ad-hoc file probing, and require both positive and negative qualification.
- Verification claims must cite the exact tested client build/commit (never a bare version label). See [../guides/tern-pane-testing.md](../guides/tern-pane-testing.md) and [../guides/tern-gui-testing.md](../guides/tern-gui-testing.md).
