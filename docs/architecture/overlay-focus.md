# Overlay, focus, and workspace lease contract

This document owns the logical vs. physical focus authority split, overlay transaction/reentrancy invariants, modal response ownership, mutually exclusive workspace screen leases, optional seat tenants, and the regression checklist. Implementation lives in `src/tui/interaction/**`, `src/tui/panels/**`, `src/app/surface/**`, and `packages/pi-tui/**`.

## 1. Authority Map

Three focus layers exist and must never be conflated:
1. **Logical overlay authority (`OverlayBroker`)**: Single source of truth for which logical overlay/modal/workspace owns interaction.
2. **Physical focus authority (`packages/pi-tui` fork)**: Owns which mounted component physically receives terminal input events, guarded by X056 `focusRevision` / release stamps.
3. **Host-derived `focusedSeat`**: Derived projection exposed to keybinding routing and surfaces — never mutated independently.
4. **X051 forwarding container**: Forwarding wrappers relay input/render without claiming independent focus authority.

## 2. Transaction & Reentrancy Invariant (§2–§4)

- **Commit logical intent BEFORE invoking any synchronous plugin/callback.** If a callback synchronously opens, closes, or replaces an overlay during notification, the newer callback operation **always wins** — the outer call must never overwrite the newer state upon returning.
- **Reentrancy matrix**:
  - `open` inside `onClose`: new overlay survives; old close does not clear it.
  - `close` inside `onOpen`: overlay remains closed; outer `open` does not re-assert focus.
  - `replace` inside `onOpen`/`onClose`: replacement wins atomically; previous focus stamp is invalidated.
  - Nested `dismissAll` / teardown: wins unconditionally and blocks further opens into a disposed broker.

## 3. Fork Focus Stamps (X056, §5)

`packages/pi-tui` attaches monotonic `focusRevision` and release stamps to focus grants. A stale async or reentrant release carrying an older revision can never strip focus from a newer owner.

## 4. Modal Response Ownership & Selection (§6)

- Blocking modals (Approvals, Questions, Save Location) own keyboard input exclusively while active; keys never leak to the composer or transcript behind them.
- **`Alt+W` no-answer navigation hold**: Allows temporarily peeking/navigating without settling or dismissing an active modal question/approval; returning restores the exact pending modal untouched.
- **Opt-in overlay text selection (X068)**: Overlays that opt in to pointer text selection allow drag-select/copy of their own rendered text without accidentally triggering backdrop dismiss or leaking clicks to underlying transcript rows.
- **Timed / continued Questions (§6.2)**: A Question with a timeout or continuation lifecycle settles cleanly on expiry or explicit answer; a late UI click after timeout/supersession is dropped and never answers a successor question.

## 7. Regression checklist for future changes

Verify whenever touching overlays, focus, fullscreen mode, or workspace leases:
- [ ] Reentrant `open`/`close`/`replace` inside callbacks leaves the newest logical intent in charge and physical focus aligned with `focusedSeat`.
- [ ] Stale `focusRevision` release cannot steal focus from a newly opened overlay or composer.
- [ ] Blocking modal absorbs all non-permitted keys (`Enter`, `Esc`, arrows, typing) with zero leak to composer/transcript.
- [ ] Closing any overlay or workspace lease restores focus cleanly to the composer (or underlying paused owner, e.g. Job Workspace → Session Hub) with no dead keyboard state; the Session Hub's Work / Side / Terminals / Team tabs share that single lease.
- [ ] **Fullscreen pointer-journey coverage gate**: Fullscreen mouse press/drag/release/click/wheel paths validate live painted geometry and reject shifted targets after repaint or resize.
- [ ] `Alt+W` peek/navigation does not submit, cancel, or lose pending modal answers.
- [ ] Switching sessions or disposing the surface tears down active optional tenants and invalidates pending captures.

## 8. By-Design Boundaries

- Overlays do not own Host business state; closing a UI overlay never cancels an already-admitted Host write or running Turn unless the user explicitly invoked a cancel action.
- Non-modal inline bands (e.g. Task Quick) are not overlays and must not enter `OverlayBroker` as blocking modals.

## 9. One-Shot Closure & Workspace Screen Leases (§9–§10)

- **One-shot closure**: Dismissing a leased screen or modal fires its close settlement at most once; duplicate close triggers are idempotent no-ops.
- **Five mutually exclusive workspace screen leases** (at most one may occupy the full workspace screen at a time; requesting a new lease refuses or cleanly replaces according to lease policy, leaving no phantom claim on refusal):
  1. **Job Workspace** (may pause and return to the same Session Hub lease)
  2. **Settings Workspace** (hosts sub-page Detail tenants and Workbench without spawning a second root lease; Plugin Manager / Diagnostics also run inside this single lease model)
  3. **Image Viewer**
  4. **Session Workspace**
  5. **Schedule Workspace**

Terminals is a Session Hub tab inside that single lease (never an independent `TerminalsOverlay`); a fullscreen Attach releases the Hub lease before entering `runExclusiveTerminal`.

## 10. Optional Seat Tenants (§11)

Lightweight composer-adjacent tenants (such as `Ctrl+R` History Search) attach as optional seat tenants rather than full-screen leases:
- Admission policy is explicit: **PARK** (temporarily yield to a higher-priority blocking modal and restore if still valid) or **REFUSE** (decline opening while a blocking owner holds the seat).
- **`SessionScopeAuthority.capture()` retirement (§11.1)**: Session-scoped optional tenants bind to a captured `SessionScopeAuthority`; any session switch or retirement immediately invalidates and tears down the tenant so stale history/draft mutations can never land in the new session.

## 11. Task Quick Accessory Band (§12)

Task Quick is a lightweight composer accessory band, not a modal overlay or workspace lease:
- Any blocking owner (modal, workspace lease, or session switch) terminates it immediately.
- Its rows unify Work, active Side conversations and on-demand running Terminals (a single `TerminalPort.list()` probe while needed; never a standing `TerminalPort.watch()`); leaving Quick, Side/Viewer switches, session resets or intervening input while probing abort the in-flight probe and discard temporary terminal rows.
- Footer `tasks` counts and the `↓ view` hint stay Work-only; Quick aggregation never changes that accounting.
- It never hijacks composer ownership permanently or creates a second task state store.
