# Terminal output safety & graphics contract

This is the single contract for projecting untrusted text onto a terminal and owning terminal graphics/control sequences in `@xmoon76/dsh-pi-tui`. Sanitizer implementations live in `src/domain/display-safety/**` and graphics owners in `src/tui/graphics/**`.

## Threat model & authority boundary

- Terminals execute control sequences (e.g. `ESC ] 52 ; … BEL` clipboard writes, title spoofing, SGR bleed) instead of displaying them. Every external byte (model output, tool output, filenames, git branches, session titles, MCP/plugin metadata) is **display material, never terminal control**.
- Only TUI-authored chrome (theme SGR, layout cursor moves, vetted OSC 8 hyperlinks, and OSC 7577 program resume) is trusted.
- **One raw source, one disposable projection**: Raw domain text/bytes remain untouched in domain models and copy/DTO payloads; sanitization runs **once** at the display boundary **before** theme styling — never after styling, never mutating the raw source, and never recomputing rendered geometry/search hits from raw bytes.

## The three sanitization policies

1. **`sanitizeDisplayText(source)` (plain text)**: Strips/neutralizes all untrusted control bytes — never emits raw `ESC`, `DEL`, `C1`, `OSC`, `DCS`, `APC`, `CSI`, or any `C0` other than `LF`.
2. **`sanitizeDisplayLog(source)` (untrusted terminal/job logs)**: Applies the strict **SGR whitelist only** (rejecting raw C1 CSI, out-of-range params, missing components, and non-SGR sequences) and appends reset boundaries so source-controlled style can never bleed past its display block. Vetted OSC 8 hyperlinks remain under their own explicit contract.
3. **`sanitizedPhysicalLine(source)` (single physical row)**: Produces one safe display line without adding a second ad-hoc sanitizer. Previews that drop records end in single-cell `…` without doubling `…` when both truncation and record-dropping occur.

**Forbidden**:
- Bypassing sanitizers on any untrusted field (cwd, model name, branch, preset, tool output, error message).
- Sanitizing *after* applying theme ANSI codes (which would strip or corrupt trusted theme styling).
- Adding a parallel single-line sanitizer helper outside the canonical module.

## Trusted terminal control channels

- **Program resume (`OSC 7577`)**: Owned exclusively by `src/client/program-resume/**`. Never consumes untrusted transcript/tool/model text and never passes through text sanitizers.
- **Terminal title (`OSC 0`) & terminal-local cwd (`OSC 7`)**: Sanitized before emission; `OSC 7` emits only verified terminal-local cwd (never a remote Host path guessed as local) and is never re-chosen inside the terminal adapter.
- **Attachment placeholder projection**: Owned by `src/domain/transcript/content-blocks.ts`; preserves exact spacing without doubling user-typed spaces.
- **Extension `slot-outlet` spans**: Keep their explicit extension-boundary presentation contract.

## Image protocol preference & graphics ownership

- **`PI_IMAGE_PROTOCOL`** selects protocol preference (`auto` / `kitty` / `sixel` / `iterm2` / `none`); it is a **protocol selection, never a capability proof** (e.g. `sixel` requires an admitted SIXEL transport; static Kitty/iTerm2 detection cannot satisfy it).
- **Kitty graphics ownership (`src/tui/graphics/**`)**: Single `KittyGraphicsCore` owner in front of the terminal writer. Only Core emits hard image data/placement commands.
- **tmux virtual Kitty backend**: A second transport under the same `KittyGraphicsCore` (never a second owner). Uses strict automatic admission when tmux passthrough is already enabled — never forces tmux configuration changes.
- **SIXEL capability & pixel gate**: Passive observation only (no active probe queries that corrupt input). `src/tui/graphics/sixel-image.ts` is the sole Direct SIXEL owner.
  - **Native tmux SIXEL** is a separate transport from Kitty passthrough and must never be collapsed into it.
  - **Zellij native SIXEL** is one negotiated pane handle; only one SIXEL owner can become paintable at a time. When both Kitty and SIXEL are available under `auto`, **Kitty wins**.
- **TSP opt-in parity**: Node-side checks prove emitted payloads carry no raw terminal control sequences; they do not prove a closed-source Tern client's internal GUI rendering.
