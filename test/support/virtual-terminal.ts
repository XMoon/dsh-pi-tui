import type { Terminal as XtermTerminalType } from "@xterm/headless";
import xterm from "@xterm/headless";
import { performance } from "node:perf_hooks";
import { TuiMainScreen, type Terminal, type TerminalProgressState } from "@xmoon76/pi-tui";

// Extract Terminal class from the module
const XtermTerminal = xterm.Terminal;
const OBSERVER_INSTALLED = Symbol.for("dsh-pi-tui.virtual-terminal.screen-observer");
const activeScreens = new Set<TuiBaseRenderState>();

interface TuiBaseRenderState {
	stopped: boolean;
	renderRequested: boolean;
	renderTimer: NodeJS.Timeout | undefined;
	immediateRenderScheduled: boolean;
	terminal?: unknown;
}

interface TuiBaseProto {
	start(this: TuiBaseRenderState): void;
	stop(this: TuiBaseRenderState, options?: unknown): void;
	[OBSERVER_INSTALLED]?: boolean;
}

/**
 * Virtual terminal for testing using xterm.js for accurate terminal emulation
 */
export class VirtualTerminal implements Terminal {
	private xterm: XtermTerminalType;
	private inputHandler?: (data: string) => void;
	private resizeHandler?: () => void;
	private _columns: number;
	private _rows: number;
	/** Test hook: every cursor visibility sequence written (hide/show), in
	 * order — asserts the FINAL cursor state after teardown. */
	readonly cursorWrites: string[] = [];
	/** Test hook: every raw chunk written to the terminal, in order — the
	 * FINAL terminal-bound bytes (framing, colors and payload alike). */
	readonly writes: string[] = [];
	private readonly writeWaiters = new Set<() => void>();
	private readonly screens = new Set<TuiBaseRenderState>();
	/** U1 synchronous process-exit restoration; tests install a spy, while an
	 * unset member keeps the runtime-capability semantics of the real sink. */
	restoreOnExit?: (before: string, after: string) => void;

	constructor(columns = 80, rows = 24) {
		this._columns = columns;
		this._rows = rows;

		// Create xterm instance with specified dimensions
		this.xterm = new XtermTerminal({
			cols: columns,
			rows: rows,
			// Disable all interactive features for testing
			disableStdin: true,
			allowProposedApi: true,
		});
	}

	start(onInput: (data: string) => void, onResize: () => void): void {
		this.inputHandler = onInput;
		this.resizeHandler = onResize;
		// Enable bracketed paste mode for consistency with ProcessTerminal
		this.xterm.write("\x1b[?2004h");
	}

	async drainInput(_maxMs?: number, _idleMs?: number): Promise<void> {
		// No-op for virtual terminal - no stdin to drain
	}

	stop(): void {
		// Disable bracketed paste mode
		this.xterm.write("\x1b[?2004l");
		this.inputHandler = undefined;
		this.resizeHandler = undefined;
	}

	write(data: string): void {
		this.writes.push(data);
		this.xterm.write(data);
		for (const waiter of [...this.writeWaiters]) waiter();
	}

	/** Attach a started TuiBase screen so waitForRender can observe pending frames. */
	attachScreen(screen: TuiBaseRenderState): void {
		this.screens.add(screen);
	}

	/** Detach a stopped TuiBase screen from pending-frame observation. */
	detachScreen(screen: TuiBaseRenderState): void {
		this.screens.delete(screen);
	}

	private hasPendingScreenRender(): boolean {
		const observed = this.screens.size > 0 ? this.screens : activeScreens;
		for (const screen of observed) {
			if (
				!screen.stopped &&
				(Boolean(screen.renderRequested) ||
					screen.renderTimer !== undefined ||
					Boolean(screen.immediateRenderScheduled))
			) {
				return true;
			}
		}
		return false;
	}

	get columns(): number {
		return this._columns;
	}

	get rows(): number {
		return this._rows;
	}

	get kittyProtocolActive(): boolean {
		// Virtual terminal always reports Kitty protocol as active for testing
		return true;
	}

	moveBy(lines: number): void {
		if (lines > 0) {
			// Move down
			this.xterm.write(`\x1b[${lines}B`);
		} else if (lines < 0) {
			// Move up
			this.xterm.write(`\x1b[${-lines}A`);
		}
		// lines === 0: no movement
	}

	hideCursor(): void {
		this.cursorWrites.push("\x1b[?25l");
		this.xterm.write("\x1b[?25l");
	}

	showCursor(): void {
		this.cursorWrites.push("\x1b[?25h");
		this.xterm.write("\x1b[?25h");
	}

	clearLine(): void {
		this.xterm.write("\x1b[K");
	}

	clearFromCursor(): void {
		this.xterm.write("\x1b[J");
	}

	clearScreen(): void {
		this.xterm.write("\x1b[2J\x1b[H"); // Clear screen and move to home (1,1)
	}

	setTitle(title: string): void {
		// OSC 0;title BEL - set terminal window title
		this.xterm.write(`\x1b]0;${title}\x07`);
	}

	setProgress(_active: boolean): void {}

	/** OSC 7501 program status (upstream v1.1.0 interface): the host never
	 *  drives it — `TuiApp` owns the single OSC 7501 writer — so the test
	 *  terminal only satisfies the Terminal contract. */
	setProgramStatus(): void {}

	/** The richer OSC 9;4 state projection (fork X059): a no-op here so a Tern
	 *  fixture can observe `paused` instead of falling back to the boolean
	 *  contract. Tests override it with their own recorder. */
	setProgressState(_state: TerminalProgressState): void {}

	// Test-specific methods not in Terminal interface

	/**
	 * Simulate keyboard input
	 */
	sendInput(data: string): void {
		if (this.inputHandler) {
			this.inputHandler(data);
		}
	}

	/**
	 * Resize the terminal
	 */
	resize(columns: number, rows: number): void {
		this._columns = columns;
		this._rows = rows;
		this.xterm.resize(columns, rows);
		if (this.resizeHandler) {
			this.resizeHandler();
		}
	}

	/**
	 * Wait for all pending writes to complete. Viewport and scroll buffer will be updated.
	 */
	async flush(): Promise<void> {
		// Write an empty string to ensure all previous writes are flushed
		return new Promise<void>((resolve) => {
			this.xterm.write("", () => resolve());
		});
	}

	/**
	 * Flush and get viewport - convenience method for tests
	 */
	async flushAndGetViewport(): Promise<string[]> {
		await this.flush();
		return this.getViewport();
	}

	/**
	 * Get the visible viewport (what's currently on screen)
	 * Note: You should use getViewportAfterWrite() for testing after writing data
	 */
	getViewport(): string[] {
		const lines: string[] = [];
		const buffer = this.xterm.buffer.active;

		// Get only the visible lines (viewport)
		for (let i = 0; i < this.xterm.rows; i++) {
			const line = buffer.getLine(buffer.viewportY + i);
			if (line) {
				lines.push(line.translateToString(true));
			} else {
				lines.push("");
			}
		}

		return lines;
	}

	/**
	 * Whether one viewport cell carries the INVERSE attribute. Transcript search
	 * no longer uses inverse for its highlight; the accessor stays available for
	 * surfaces/tests that assert an inverse attribute of their own.
	 */
	getCellInverse(row: number, col: number): boolean {
		const buffer = this.xterm.buffer.active;
		const line = buffer.getLine(buffer.viewportY + row);
		const cell = line?.getCell(col);
		return (cell?.isInverse() ?? 0) !== 0;
	}

	/**
	 * Whether one viewport cell carries the BOLD attribute — the Task Quick
	 * selected row's `textStrong` label ink (B4-B addendum).
	 */
	getCellBold(row: number, col: number): boolean {
		const buffer = this.xterm.buffer.active;
		const line = buffer.getLine(buffer.viewportY + row);
		const cell = line?.getCell(col);
		return (cell?.isBold() ?? 0) !== 0;
	}

	/**
	 * Whether one viewport cell carries the UNDERLINE attribute. Transcript
	 * search uses themed background blocks, not underline; the accessor stays
	 * available for surfaces/tests that assert an underline of their own.
	 */
	getCellUnderline(row: number, col: number): boolean {
		const buffer = this.xterm.buffer.active;
		const line = buffer.getLine(buffer.viewportY + row);
		const cell = line?.getCell(col);
		return (cell?.isUnderline() ?? 0) !== 0;
	}

	/**
	 * Get the truecolor foreground (0xRRGGBB) of one viewport cell, or
	 * undefined when the cell has no RGB foreground (default/palette) — used
	 * by theme tests to observe which palette a surface rendered with.
	 */
	getCellFgRgb(row: number, col: number): number | undefined {
		const buffer = this.xterm.buffer.active;
		const line = buffer.getLine(buffer.viewportY + row);
		if (line === undefined) return undefined;
		const cell = line.getCell(col);
		if (cell === undefined || !cell.isFgRGB()) return undefined;
		return cell.getFgColor();
	}

	/**
	 * Get the truecolor background (0xRRGGBB) of one viewport cell, or
	 * undefined when the cell has no RGB background (default/palette) —
	 * used by the user-bubble tests to observe the row's background block.
	 */
	getCellBgRgb(row: number, col: number): number | undefined {
		const buffer = this.xterm.buffer.active;
		const line = buffer.getLine(buffer.viewportY + row);
		if (line === undefined) return undefined;
		const cell = line.getCell(col);
		if (cell === undefined || !cell.isBgRGB()) return undefined;
		return cell.getBgColor();
	}

	/**
	 * Get the painted character(s) of one viewport cell. A wide glyph owns its
	 * lead cell; the environment's own width model is authoritative here, so
	 * tests never have to assume the renderer's `visibleWidth` table and the
	 * terminal's agree (an emoji bullet may occupy a different number of cells
	 * than the string-width model reports).
	 */
	getCellText(row: number, col: number): string | undefined {
		const buffer = this.xterm.buffer.active;
		const line = buffer.getLine(buffer.viewportY + row);
		return line?.getCell(col)?.getChars();
	}

	/**
	 * Every contiguous run of viewport cells painted with one truecolor RGB
	 * background, as `{ row, startCol, endCol, text }` in row/cell order. The
	 * text is read from the terminal's OWN cells, so a test never has to assume
	 * the renderer's `visibleWidth` table and the terminal's agree.
	 */
	getRgbBackgroundRuns(rgb: number): Array<{ row: number; startCol: number; endCol: number; text: string }> {
		const buffer = this.xterm.buffer.active;
		const runs: Array<{ row: number; startCol: number; endCol: number; text: string }> = [];
		for (let row = 0; row < this._rows; row++) {
			const line = buffer.getLine(buffer.viewportY + row);
			if (line === undefined) continue;
			let run: { row: number; startCol: number; endCol: number; text: string } | undefined;
			for (let col = 0; col < this._columns; col++) {
				const cell = line.getCell(col);
				const painted = cell !== undefined && cell.isBgRGB() && cell.getBgColor() === rgb;
				if (painted) {
					const text = cell.getChars();
					if (run === undefined) run = { row, startCol: col, endCol: col + 1, text };
					else {
						run.endCol = col + 1;
						run.text += text;
					}
					continue;
				}
				if (run !== undefined) {
					runs.push(run);
					run = undefined;
				}
			}
			if (run !== undefined) runs.push(run);
		}
		return runs;
	}

	/**
	 * Get the entire scroll buffer
	 */
	getScrollBuffer(): string[] {
		const lines: string[] = [];
		const buffer = this.xterm.buffer.active;

		// Get all lines in the buffer (including scrollback)
		for (let i = 0; i < buffer.length; i++) {
			const line = buffer.getLine(i);
			if (line) {
				lines.push(line.translateToString(true));
			} else {
				lines.push("");
			}
		}

		return lines;
	}

	/**
	 * Clear the terminal viewport
	 */
	clear(): void {
		this.xterm.clear();
	}

	/**
	 * Reset the terminal completely
	 */
	reset(): void {
		this.xterm.reset();
	}

	/**
	 * Get cursor position
	 */
	getCursorPosition(): { x: number; y: number } {
		const buffer = this.xterm.buffer.active;
		return {
			x: buffer.cursorX,
			y: buffer.cursorY,
		};
	}

	/** Wait for TUI's throttled render pipeline to settle. */
	async waitForRender(): Promise<void> {
		await new Promise<void>((resolve) => process.nextTick(resolve));
		await new Promise<void>((resolve) => setTimeout(resolve, 20));
		const deadline = performance.now() + 250;
		while (this.hasPendingScreenRender() && performance.now() < deadline) {
			await new Promise<void>((resolve) => {
				const done = () => {
					clearTimeout(timer);
					this.writeWaiters.delete(done);
					resolve();
				};
				const timer = setTimeout(done, 5);
				this.writeWaiters.add(done);
			});
			await new Promise<void>((resolve) => process.nextTick(resolve));
		}
		await this.flush();
	}

	/**
	 * Wait until the flushed viewport satisfies `predicate`, polling in short
	 * steps rather than relying on a single fixed render timer. On timeout, the
	 * thrown error includes the last observed viewport text.
	 */
	async waitForViewport(
		predicate: (viewport: readonly string[]) => boolean,
		options?: { readonly timeoutMs?: number; readonly message?: string },
	): Promise<string[]> {
		const timeoutMs = options?.timeoutMs ?? 3_000;
		const deadline = Date.now() + timeoutMs;
		let viewport = await this.flushAndGetViewport();
		while (!predicate(viewport)) {
			if (Date.now() >= deadline) {
				const message = options?.message ?? "timed out waiting for viewport condition";
				throw new Error(`${message}:\n${viewport.join("\n")}`);
			}
			await new Promise<void>((resolve) => setTimeout(resolve, 4));
			viewport = await this.flushAndGetViewport();
		}
		return viewport;
	}
}

const tuiBaseProto = Object.getPrototypeOf(TuiMainScreen.prototype) as TuiBaseProto;
if (tuiBaseProto[OBSERVER_INSTALLED] !== true) {
	const originalStart = tuiBaseProto.start;
	const originalStop = tuiBaseProto.stop;
	tuiBaseProto.start = function (this: TuiBaseRenderState): void {
		originalStart.call(this);
		activeScreens.add(this);
		if (this.terminal instanceof VirtualTerminal) this.terminal.attachScreen(this);
	};
	tuiBaseProto.stop = function (this: TuiBaseRenderState, options?: unknown): void {
		try {
			originalStop.call(this, options);
		} finally {
			activeScreens.delete(this);
			if (this.terminal instanceof VirtualTerminal) this.terminal.detachScreen(this);
		}
	};
	Object.defineProperty(tuiBaseProto, OBSERVER_INSTALLED, { value: true });
}
