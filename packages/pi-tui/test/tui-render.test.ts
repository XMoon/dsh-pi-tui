import assert from "node:assert";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { Terminal as XtermTerminalType } from "@xterm/headless";
import { Image } from "../src/components/image.ts";
import { Input } from "../src/components/input.ts";
import type { Terminal } from "../src/terminal.ts";
import {
	deleteKittyImage,
	deleteKittyImagePlacement,
	encodeKitty,
	getMaxKittyImageRows,
	registerKittyImageMetadata,
	resetCapabilitiesCache,
	setCapabilities,
	setCellDimensions,
} from "../src/terminal-image.ts";
import { Container, type Component, CURSOR_MARKER, renderFakeCursor, type TUI } from "../src/tui.ts";
import { TuiMainScreen } from "../src/tui-main-screen.ts";
import { sliceByColumn } from "../src/utils.ts";
import { VirtualTerminal } from "./virtual-terminal.ts";

class TestComponent implements Component {
	lines: string[] = [];
	render(_width: number): string[] {
		return this.lines;
	}
	invalidate(): void {}
}

class InputComponent extends TestComponent {
	renderCount = 0;

	override render(width: number): string[] {
		this.renderCount += 1;
		return super.render(width);
	}

	handleInput(data: string): void {
		this.lines = [data];
	}
}

class TestableMainScreen extends TuiMainScreen {
	setStopState(lines: string[], hardwareCursorRow: number): void {
		const state = this as unknown as { previousLines: string[]; hardwareCursorRow: number };
		state.previousLines = lines;
		state.hardwareCursorRow = hardwareCursorRow;
	}

	invokeBeforeStop(): void {
		this.beforeTerminalStop({ preserveScreen: false });
	}
}

const MAX_RENDER_WRITE_CHARS = 1024 * 1024;

class BoundedWriteTerminal implements Terminal {
	readonly writes: string[] = [];
	columns = 80;
	rows = 24;
	readonly kittyProtocolActive = false;

	start(_onInput: (data: string) => void, _onResize: () => void): void {}
	stop(): void {}
	async drainInput(_maxMs?: number, _idleMs?: number): Promise<void> {}
	write(data: string): void {
		this.writes.push(data);
	}
	moveBy(_lines: number): void {}
	hideCursor(): void {}
	showCursor(): void {}
	clearLine(): void {}
	clearFromCursor(): void {}
	clearScreen(): void {}
	setTitle(_title: string): void {}
	setProgress(_active: boolean): void {}
	setProgramStatus(): void {}
}

class LoggingVirtualTerminal extends VirtualTerminal {
	private writes: string[] = [];

	override write(data: string): void {
		this.writes.push(data);
		super.write(data);
	}

	getWrites(): string {
		return this.writes.join("");
	}

	clearWrites(): void {
		this.writes = [];
	}
}

async function withEnv<T>(updates: Record<string, string | undefined>, run: () => Promise<T>): Promise<T> {
	const previousValues = new Map<string, string | undefined>();
	for (const [key, value] of Object.entries(updates)) {
		previousValues.set(key, process.env[key]);
		if (value === undefined) {
			delete process.env[key];
		} else {
			process.env[key] = value;
		}
	}

	try {
		return await run();
	} finally {
		for (const [key, value] of previousValues) {
			if (value === undefined) {
				delete process.env[key];
			} else {
				process.env[key] = value;
			}
		}
	}
}

function getCellItalic(terminal: VirtualTerminal, row: number, col: number): number {
	const xterm = (terminal as unknown as { xterm: XtermTerminalType }).xterm;
	const buffer = xterm.buffer.active;
	const line = buffer.getLine(buffer.viewportY + row);
	assert.ok(line, `Missing buffer line at row ${row}`);
	const cell = line.getCell(col);
	assert.ok(cell, `Missing cell at row ${row} col ${col}`);
	return cell.isItalic();
}

describe("TUI render scheduling", () => {
	it("renders keyboard input without waiting for a throttled frame", async () => {
		const terminal = new VirtualTerminal(40, 10);
		const tui: TUI = new TuiMainScreen(terminal);
		const component = new InputComponent();
		component.lines = ["initial"];
		tui.addChild(component);
		tui.setFocus(component);
		tui.start();
		tui.renderNow();
		const renderCountBeforeInput = component.renderCount;

		// Queue a normal throttled render first. Keyboard input should preempt it.
		component.lines = ["pending"];
		tui.requestRender();
		terminal.sendInput("first");
		terminal.sendInput("second");
		terminal.sendInput("typed");
		await new Promise<void>((resolve) => process.nextTick(resolve));

		assert.strictEqual(component.renderCount, renderCountBeforeInput + 1);
		assert.deepStrictEqual(component.lines, ["typed"]);
		tui.stop();
	});

	it("spaces out content frames by twice their median cost", async () => {
		const { tui, component, lastFrameStart } = startSlowTui();

		component.lines = ["next"];
		tui.requestRender();
		const frameAt = await waitForRenderOf(component);

		// Five 40 ms frames make the interval 80 ms, measured from the start of the last frame.
		assert.ok(frameAt - lastFrameStart >= 75, `content frame after ${frameAt - lastFrameStart} ms`);
		tui.stop();
	});

	it("does not space out frames after a single slow frame", async () => {
		// The median of the last five costs is 2 ms; their average would make the interval about 70 ms.
		const { tui, component, lastFrameStart } = startSlowTui([160, 2, 2, 2, 2]);

		component.lines = ["next"];
		tui.requestRender();
		const frameAt = await waitForRenderOf(component);

		assert.ok(frameAt - lastFrameStart < 50, `content frame after ${frameAt - lastFrameStart} ms`);
		tui.stop();
	});

	it("renders a view change at the minimum interval after expensive frames", async () => {
		const { tui, component, lastFrameStart } = startSlowTui();

		tui.requestViewChange();
		const frameAt = await waitForRenderOf(component);

		assert.ok(frameAt - lastFrameStart < 75, `view frame after ${frameAt - lastFrameStart} ms`);
		tui.stop();
	});

	it("lets a view change preempt a content frame waiting for its longer interval", async () => {
		const { tui, component, lastFrameStart } = startSlowTui();

		component.lines = ["next"];
		tui.requestRender();
		await new Promise<void>((resolve) => process.nextTick(resolve));
		tui.requestViewChange();
		const frameAt = await waitForRenderOf(component);

		assert.ok(frameAt - lastFrameStart < 75, `frame after ${frameAt - lastFrameStart} ms`);
		tui.stop();
	});
});

/** A component whose render takes `costMs` of wall time and records when each render started. */
class SlowComponent extends TestComponent {
	costMs = 40;
	renderStarts: number[] = [];

	override render(width: number): string[] {
		this.renderStarts.push(performance.now());
		const end = performance.now() + this.costMs;
		while (performance.now() < end) {}
		return super.render(width);
	}
}

class ViewChangeTui extends TuiMainScreen {
	requestViewChange(): void {
		this.requestViewRender();
	}
}

/** Start a TUI whose last frames took `costs` ms each, by default five frames of 40 ms. */
function startSlowTui(costs = [40, 40, 40, 40, 40]): {
	tui: ViewChangeTui;
	component: SlowComponent;
	lastFrameStart: number;
} {
	const tui = new ViewChangeTui(new VirtualTerminal(40, 10));
	const component = new SlowComponent();
	component.lines = ["initial"];
	tui.addChild(component);
	tui.start();
	for (const cost of costs) {
		component.costMs = cost;
		tui.renderNow();
	}
	component.costMs = 0;
	return { tui, component, lastFrameStart: component.renderStarts.at(-1)! };
}

async function waitForRenderOf(component: SlowComponent): Promise<number> {
	const count = component.renderStarts.length;
	while (component.renderStarts.length === count) await new Promise((resolve) => setTimeout(resolve, 1));
	return component.renderStarts.at(-1)!;
}

describe("TUI debug logging", () => {
	it("writes redraw logs to the provided directory", async () => {
		const logDir = mkdtempSync(join(tmpdir(), "pi-tui-log-"));
		try {
			await withEnv({ PI_TUI_DEBUG_REDRAW: "1" }, async () => {
				const terminal = new VirtualTerminal(40, 10);
				const tui: TUI = new TuiMainScreen(terminal, undefined, logDir);
				const component = new TestComponent();
				tui.addChild(component);
				component.lines = ["test"];
				tui.start();
				await terminal.waitForRender();

				assert.match(readFileSync(join(logDir, "pi-tui-debug.log"), "utf-8"), /fullRender: first render/);
				tui.stop();
			});
		} finally {
			rmSync(logDir, { recursive: true, force: true });
		}
	});
});

describe("TUI bounded render output", () => {
	it("does not write duplicate cursor markers to the terminal", () => {
		const terminal = new BoundedWriteTerminal();
		const tui = new TuiMainScreen(terminal);
		const component = new TestComponent();
		// Regression for #9257: terminals may render the payload of a leaked APC marker.
		component.lines = [`\x1b[31m界🙂\x1b[0m${CURSOR_MARKER} world${CURSOR_MARKER}`];
		tui.addChild(component);

		tui.renderNow();

		const output = terminal.writes.join("");
		assert.ok(output.includes("\x1b[31m界🙂\x1b[0m world"), "visible styled text should be preserved");
		assert.ok(!output.includes(CURSOR_MARKER), "internal cursor markers must not reach the terminal");
		assert.ok(output.includes("\x1b[5G"), "the first marker should keep the cursor at visible column 4");
	});

	it("does not write cursor markers from other visible or scrollback lines", () => {
		const terminal = new BoundedWriteTerminal();
		terminal.rows = 2;
		const tui = new TuiMainScreen(terminal);
		const component = new TestComponent();
		// Regression for #9257: cursor extraction must not leave markers on other rendered lines.
		component.lines = [`offscreen${CURSOR_MARKER}`, `a${CURSOR_MARKER}`, `visible-b${CURSOR_MARKER}`];
		tui.addChild(component);

		tui.renderNow();

		const output = terminal.writes.join("");
		assert.ok(output.includes("offscreen"), "full renders should preserve scrollback content");
		assert.ok(output.includes("a"), "full renders should preserve other visible lines");
		assert.ok(!output.includes(CURSOR_MARKER), "internal cursor markers must not reach the terminal");
		assert.ok(output.includes("\x1b[10G"), "the bottom visible marker should determine the cursor column");
	});

	it("splits a large full render without changing its output", () => {
		const terminal = new BoundedWriteTerminal();
		const tui = new TuiMainScreen(terminal);
		const component = new TestComponent();
		const kittyLine = `\x1b_Ga=T,f=100;${"A".repeat(1_200_000)}\x1b\\`;
		component.lines = [kittyLine, kittyLine];
		tui.addChild(component);

		tui.renderNow();

		assert.ok(terminal.writes.length > 2, "large output should be split across terminal writes");
		assert.ok(
			terminal.writes.every((write) => write.length <= MAX_RENDER_WRITE_CHARS),
			"each terminal write should stay below the configured limit",
		);
		assert.strictEqual(
			terminal.writes.join(""),
			`\x1b[?2026h${kittyLine}\r\n${kittyLine}\x1b[?2026l`,
			"chunking must preserve the synchronized render output",
		);
	});

	it("splits large differential updates without a full redraw", () => {
		const terminal = new BoundedWriteTerminal();
		const tui = new TuiMainScreen(terminal);
		const component = new TestComponent();
		tui.addChild(component);
		component.lines = ["before"];
		tui.renderNow();
		terminal.writes.length = 0;

		const kittyLine = `\x1b_Ga=T,f=100;${"A".repeat(1_200_000)}\x1b\\`;
		component.lines = ["before", kittyLine, kittyLine];
		tui.renderNow();

		assert.ok(terminal.writes.length > 2, "large output should be split across terminal writes");
		assert.ok(terminal.writes.every((write) => write.length <= MAX_RENDER_WRITE_CHARS));
		const output = terminal.writes.join("");
		assert.ok(output.startsWith("\x1b[?2026h"));
		assert.ok(output.endsWith("\x1b[?2026l"));
		assert.ok(!output.includes("\x1b[2J"), "the update should stay on the differential render path");
	});
});

describe("TUI OSC 133 markers", () => {
	it("does not write OSC 133 prompt markers to the terminal", () => {
		// Terminals read 133;A as a new shell prompt and drop the OSC 7501 program status.
		const terminal = new BoundedWriteTerminal();
		const tui = new TuiMainScreen(terminal);
		const component = new TestComponent();
		tui.addChild(component);
		component.lines = ["\x1b]133;A\x07prompt", "\x1b]133;B\x07\x1b]133;C\x07output"];
		tui.renderNow();
		component.lines = [...component.lines, "\x1b]133;A\x1b\\reply", "\x1b]133;B\x1b\\\x1b]133;C\x1b\\done"];
		tui.renderNow();

		const output = terminal.writes.join("");
		assert.ok(!output.includes("\x1b]133;"), "regular mode must not emit OSC 133 markers");
		for (const text of ["prompt", "output", "reply", "done"]) assert.ok(output.includes(text));
	});
});

/** Set each environment variable to `value`, returning a function that restores the previous state. */
function overrideEnv(names: readonly string[], value: string): () => void {
	const previousValues = names.map((name) => [name, process.env[name]] as const);
	for (const name of names) {
		process.env[name] = value;
	}
	return () => {
		for (const [name, previousValue] of previousValues) {
			if (previousValue === undefined) delete process.env[name];
			else process.env[name] = previousValue;
		}
	};
}

describe("TUI overwide line handling without configured log directory", () => {
	it("truncates overwide lines instead of writing a crash dump (dsh-pi-tui divergence X033)", async () => {
		// Upstream v0.85.1 crashes on an overwide non-image line and writes a
		// crash dump to os.tmpdir(). The fork's X033 divergence truncates
		// every non-image line to the terminal width BEFORE the differential
		// render, so the upstream crash path is unreachable for non-image
		// lines — verify the fork behavior: no throw, no crash log, and the
		// truncated line in the output. os.tmpdir() reads TMPDIR on POSIX and
		// TEMP/TMP on Windows, so override all three to prove nothing is
		// written to the temp directory.
		const crashDir = mkdtempSync(join(tmpdir(), "pi-tui-crash-"));
		const crashLogPath = join(crashDir, "pi-tui-crash.log");
		const restoreTmpdirEnv = overrideEnv(["TMPDIR", "TEMP", "TMP"], crashDir);
		try {
			const terminal = new LoggingVirtualTerminal(40, 10);
			const tui: TUI = new TuiMainScreen(terminal);
			const component = new TestComponent();
			tui.addChild(component);
			component.lines = ["ok"];
			tui.start();
			await terminal.waitForRender();

			// Width overflow is truncated in the differential render path
			component.lines = ["ok", "x".repeat(60)];
			assert.doesNotThrow(() => tui.renderNow());
			assert.ok(
				!existsSync(crashLogPath),
				"the X033 truncation must prevent the upstream crash-dump path",
			);
			const output = terminal.getWrites();
			assert.ok(output.includes("x".repeat(40)), "the overwide line must be truncated to the terminal width");
		} finally {
			restoreTmpdirEnv();
			rmSync(crashDir, { recursive: true, force: true });
		}
	});

});

describe("TUI Kitty image cleanup", () => {
	it("clears reserved Kitty image rows before drawing appended image placements", async () => {
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		setCellDimensions({ widthPx: 10, heightPx: 10 });
		try {
			const terminal = new LoggingVirtualTerminal(40, 10);
			const tui: TUI = new TuiMainScreen(terminal);
			const component = new TestComponent();
			tui.addChild(component);

			component.lines = ["before"];
			tui.start();
			await terminal.waitForRender();
			terminal.clearWrites();

			const image = new Image(
				"AAAA",
				"image/png",
				{ fallbackColor: (value) => value },
				{ maxWidthCells: 2 },
				{ widthPx: 20, heightPx: 20 },
			);
			const imageLines = image.render(40);
			const imageSequence = imageLines[0];
			component.lines = ["before", ...imageLines, "after"];
			tui.requestRender();
			await terminal.waitForRender();

			const writes = terminal.getWrites();
			assert.ok(
				writes.includes(`\x1b[2K\r\n\x1b[2K\x1b[1A${imageSequence}\x1b[1B`),
				"reserved rows should be cleared before the image placement is drawn",
			);
			assert.ok(
				!writes.includes(`${imageSequence}\r\n\x1b[2K`),
				"reserved row clears must not run after the image placement is drawn",
			);

			tui.stop();
		} finally {
			resetCapabilitiesCache();
			setCellDimensions({ widthPx: 9, heightPx: 18 });
		}
	});

	it("falls back to full redraw when a Kitty image is taller than the screen", async () => {
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		setCellDimensions({ widthPx: 10, heightPx: 10 });
		try {
			const terminal = new LoggingVirtualTerminal(40, 2);
			const tui: TUI = new TuiMainScreen(terminal);
			const component = new TestComponent();
			tui.addChild(component);

			component.lines = ["before"];
			tui.start();
			await terminal.waitForRender();
			const redrawsBeforeImage = tui.fullRedraws;
			terminal.clearWrites();

			const image = new Image(
				"AAAA",
				"image/png",
				{ fallbackColor: (value) => value },
				{ maxWidthCells: 3 },
				{ widthPx: 30, heightPx: 30 },
			);
			component.lines = ["before", ...image.render(40), "after"];
			tui.requestRender();
			await terminal.waitForRender();

			assert.ok(tui.fullRedraws > redrawsBeforeImage, "an image taller than the screen should force a full redraw");
			assert.ok(terminal.getWrites().includes("\x1b[2J"), "fallback should clear and fully redraw");

			tui.stop();
		} finally {
			resetCapabilitiesCache();
			setCellDimensions({ widthPx: 9, heightPx: 18 });
		}
	});

	// #12548
	it("appends Kitty images that scroll the screen without a full redraw", async () => {
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		setCellDimensions({ widthPx: 10, heightPx: 10 });
		try {
			const terminal = new LoggingVirtualTerminal(40, 5);
			const tui: TUI = new TuiMainScreen(terminal);
			const component = new TestComponent();
			tui.addChild(component);

			component.lines = ["l0", "l1", "l2", "l3", "l4"];
			tui.start();
			await terminal.waitForRender();
			const redrawsBeforeImage = tui.fullRedraws;
			terminal.clearWrites();

			const image = new Image(
				"AAAA",
				"image/png",
				{ fallbackColor: (value) => value },
				{ maxWidthCells: 3 },
				{ widthPx: 30, heightPx: 30 },
			);
			const imageLines = image.render(40);
			const imageSequence = imageLines[0];
			component.lines = ["l0", "l1", "l2", "l3", "l4", ...imageLines, "after"];
			tui.requestRender();
			await terminal.waitForRender();

			const writes = terminal.getWrites();
			assert.strictEqual(tui.fullRedraws, redrawsBeforeImage, "appended image should stay differential");
			assert.ok(!writes.includes("\x1b[2J"), "appended image must not clear the screen");
			assert.ok(!writes.includes("\x1b[3J"), "appended image must not clear the scrollback");
			assert.ok(
				writes.includes(`\x1b[2K\r\n\x1b[2K\r\n\x1b[2K\x1b[2A${imageSequence}\x1b[2B`),
				"reserved rows should scroll into view before the image placement is drawn",
			);

			const viewport = terminal.getViewport();
			assert.strictEqual(viewport[0]?.trim(), "l4");
			assert.strictEqual(viewport[4]?.trim(), "after");

			component.lines = [...component.lines, "more"];
			tui.requestRender();
			await terminal.waitForRender();
			assert.strictEqual(tui.fullRedraws, redrawsBeforeImage, "later output should stay differential");
			assert.strictEqual(terminal.getViewport()[4]?.trim(), "more");

			tui.stop();
		} finally {
			resetCapabilitiesCache();
			setCellDimensions({ widthPx: 9, heightPx: 18 });
		}
	});

	it("reserves Kitty image rows before drawing during full redraws", async () => {
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		setCellDimensions({ widthPx: 10, heightPx: 10 });
		try {
			const terminal = new LoggingVirtualTerminal(40, 5);
			const tui: TUI = new TuiMainScreen(terminal);
			const component = new TestComponent();
			tui.addChild(component);

			component.lines = ["l0", "l1", "l2", "l3", "l4"];
			tui.start();
			await terminal.waitForRender();
			const redrawsBeforeImage = tui.fullRedraws;
			terminal.clearWrites();

			const image = new Image(
				"AAAA",
				"image/png",
				{ fallbackColor: (value) => value },
				{ maxWidthCells: 3 },
				{ widthPx: 30, heightPx: 30 },
			);
			const imageLines = image.render(40);
			const imageSequence = imageLines[0];
			component.lines = ["l0", "l1", "l2", "l3", "l4", ...imageLines, "after"];
			tui.requestRender(true);
			await terminal.waitForRender();

			const writes = terminal.getWrites();
			assert.ok(tui.fullRedraws > redrawsBeforeImage, "forced render should be a full redraw");
			assert.ok(
				writes.includes(`\r\n\r\n\x1b[2A${imageSequence}\x1b[2B`),
				"full redraw should reserve visible image rows before drawing the placement",
			);
			assert.ok(
				!writes.includes(`${imageSequence}\r\n\x1b[0m`),
				"full redraw must not write reserved padding rows after drawing the placement",
			);

			tui.stop();
		} finally {
			resetCapabilitiesCache();
			setCellDimensions({ widthPx: 9, heightPx: 18 });
		}
	});

	it("does not use cursor-up placement for Kitty images taller than the viewport", async () => {
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		setCellDimensions({ widthPx: 10, heightPx: 10 });
		try {
			const terminal = new LoggingVirtualTerminal(40, 5);
			const tui: TUI = new TuiMainScreen(terminal);
			const component = new TestComponent();
			tui.addChild(component);

			component.lines = ["before"];
			tui.start();
			await terminal.waitForRender();
			terminal.clearWrites();

			const image = new Image(
				"AAAA",
				"image/png",
				{ fallbackColor: (value) => value },
				{ maxWidthCells: 6 },
				{ widthPx: 60, heightPx: 60 },
			);
			const imageLines = image.render(40);
			const imageSequence = imageLines[0];
			assert.ok(imageLines.length > terminal.rows, "test image should exceed the viewport height");

			component.lines = ["before", ...imageLines, "after"];
			tui.requestRender(true);
			await terminal.waitForRender();

			const writes = terminal.getWrites();
			assert.ok(writes.includes(imageSequence), "image placement should be drawn");
			assert.ok(
				!writes.includes(`\x1b[${imageLines.length - 1}A${imageSequence}`),
				"taller-than-viewport images must keep the #4461 first-row placement path",
			);

			tui.stop();
		} finally {
			resetCapabilitiesCache();
			setCellDimensions({ widthPx: 9, heightPx: 18 });
		}
	});

	it("deletes changed image ids before drawing moved placements", async () => {
		const terminal = new LoggingVirtualTerminal(40, 10);
		const tui: TUI = new TuiMainScreen(terminal);
		const component = new TestComponent();
		tui.addChild(component);

		const oldImage = encodeKitty("AAAA", { columns: 2, rows: 2, imageId: 42, moveCursor: false });
		component.lines = ["top", oldImage];
		tui.start();
		await terminal.waitForRender();
		terminal.clearWrites();

		const newImage = encodeKitty("BBBB", { columns: 2, rows: 1, imageId: 42, moveCursor: false });
		component.lines = [newImage, ""];
		tui.requestRender();
		await terminal.waitForRender();

		const writes = terminal.getWrites();
		const deleteIndex = writes.indexOf(deleteKittyImage(42));
		const drawIndex = writes.indexOf(newImage);
		assert.ok(deleteIndex >= 0, "changed old image should be deleted");
		assert.ok(drawIndex >= 0, "new image should be drawn");
		assert.ok(deleteIndex < drawIndex, "old image must be deleted before the new placement is drawn");

		tui.stop();
	});

	it("redraws image lines when an earlier reserved image row changes", async () => {
		const terminal = new LoggingVirtualTerminal(40, 10);
		const tui: TUI = new TuiMainScreen(terminal);
		const component = new TestComponent();
		tui.addChild(component);

		const image = encodeKitty("AAAA", { columns: 2, rows: 2, imageId: 88, moveCursor: false });
		component.lines = ["", image];
		tui.start();
		await terminal.waitForRender();
		terminal.clearWrites();

		component.lines = ["covered", image];
		tui.requestRender();
		await terminal.waitForRender();

		const writes = terminal.getWrites();
		const deleteIndex = writes.indexOf(deleteKittyImage(88));
		const drawIndex = writes.indexOf(image);
		assert.ok(deleteIndex >= 0, "image should be deleted when a reserved row changes");
		assert.ok(drawIndex >= 0, "unchanged image line should be redrawn after deleting the placement");
		assert.ok(deleteIndex < drawIndex, "old placement must be deleted before the image line is redrawn");
		assert.ok(!writes.includes("\x1b[2J"), "reserved row changes should not force a full redraw");

		tui.stop();
	});

	it("deletes previously rendered image ids during full redraws", async () => {
		const terminal = new LoggingVirtualTerminal(40, 10);
		const tui: TUI = new TuiMainScreen(terminal);
		const component = new TestComponent();
		tui.addChild(component);

		component.lines = [encodeKitty("AAAA", { columns: 2, rows: 2, imageId: 77, moveCursor: false })];
		tui.start();
		await terminal.waitForRender();
		terminal.clearWrites();

		component.lines = ["plain text"];
		tui.requestRender(true);
		await terminal.waitForRender();

		const writes = terminal.getWrites();
		const deleteIndex = writes.indexOf(deleteKittyImage(77));
		const clearIndex = writes.indexOf("\x1b[2J");
		assert.ok(deleteIndex >= 0, "previous image should be deleted during full redraw");
		assert.ok(clearIndex >= 0, "full redraw should clear the screen");
		assert.ok(deleteIndex < clearIndex, "old image should be deleted before the screen is cleared");

		tui.stop();
	});
});

describe("TUI Native Kitty overlay preemption (X077)", () => {
	/** A managed `a=p` placement anchor reserving `rows` cell rows, followed by
	 *  `rows - 1` empty frame lines in the component's own render. */
	const nativeAnchor = (imageId: number, placementId: number, columns: number, rows: number): string =>
		`\x1b_Ga=p,i=${imageId},p=${placementId},c=${columns},r=${rows},C=1,q=2;\x1b\\`;

	it("yields a native placement covered on its anchor row and restores it after close", async () => {
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		setCellDimensions({ widthPx: 10, heightPx: 10 });
		try {
			const terminal = new LoggingVirtualTerminal(40, 10);
			const tui: TUI = new TuiMainScreen(terminal);
			const component = new TestComponent();
			tui.addChild(component);
			const anchor = nativeAnchor(4242, 1, 2, 3);
			component.lines = ["top", anchor, "", "", "bottom"];
			tui.start();
			await terminal.waitForRender();
			assert.ok(terminal.getWrites().includes(anchor), "the placement paints while nothing covers it");
			terminal.clearWrites();

			const overlay = new TestComponent();
			overlay.lines = ["MODAL"];
			const handle = tui.showOverlay(overlay, { row: 1, col: 0, width: 10 });
			tui.renderNow();
			await terminal.waitForRender();
			const covered = terminal.getWrites();
			assert.ok(
				covered.includes(deleteKittyImagePlacement(4242, 1)),
				"the covered placement is removed before the overlay text, keeping its data",
			);
			assert.ok(!covered.includes(deleteKittyImage(4242)), "a covered a=p placement never frees its data");
			assert.ok(!covered.includes(anchor), "the covered placement is not painted in this frame");
			assert.ok(covered.includes("MODAL"), "the overlay text itself is painted");
			assert.ok(!covered.includes("\x1b[2J"), "covering an image does not clear the screen");
			assert.ok(!covered.includes("\x1b[3J"), "covering an image does not clear scrollback");
			assert.ok(terminal.getViewport()[1]?.includes("MODAL"), "the overlay wins the anchor row");

			handle.hide();
			terminal.clearWrites();
			tui.renderNow();
			await terminal.waitForRender();
			const restored = terminal.getWrites();
			assert.ok(restored.includes(anchor), "the same placement returns after the overlay closes");
			assert.ok(!restored.includes(deleteKittyImage(4242)), "closing does not delete the image again");
			assert.ok(!restored.includes(deleteKittyImagePlacement(4242, 1)), "closing frees nothing");
			assert.equal(terminal.getViewport()[1], "", "the image row carries no stale overlay text");
			tui.stop();
		} finally {
			resetCapabilitiesCache();
			setCellDimensions({ widthPx: 9, heightPx: 18 });
		}
	});

	it("yields the whole native placement when only a body row is covered", async () => {
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		setCellDimensions({ widthPx: 10, heightPx: 10 });
		try {
			const terminal = new LoggingVirtualTerminal(40, 10);
			const tui: TUI = new TuiMainScreen(terminal);
			const component = new TestComponent();
			tui.addChild(component);
			const anchor = nativeAnchor(5151, 2, 2, 3);
			component.lines = ["top", anchor, "", "", "bottom"];
			tui.start();
			await terminal.waitForRender();
			terminal.clearWrites();

			// The overlay lands on the block's second row; the anchor row stays outside it.
			const overlay = new TestComponent();
			overlay.lines = ["MODAL"];
			const handle = tui.showOverlay(overlay, { row: 2, col: 0, width: 10 });
			tui.renderNow();
			await terminal.waitForRender();
			const covered = terminal.getWrites();
			assert.ok(covered.includes(deleteKittyImagePlacement(5151, 2)), "the covered block yields its placement as a whole");
			assert.ok(!covered.includes(deleteKittyImage(5151)), "a body-row hit never frees the block data");
			assert.ok(!covered.includes(anchor), "a body-row hit must not keep painting the placement");
			assert.ok(covered.includes("MODAL"), "the overlay body row is painted");
			assert.ok(terminal.getViewport()[2]?.includes("MODAL"), "the overlay body row is readable");

			handle.hide();
			terminal.clearWrites();
			tui.renderNow();
			await terminal.waitForRender();
			assert.ok(terminal.getWrites().includes(anchor), "the placement returns after the overlay closes");
			tui.stop();
		} finally {
			resetCapabilitiesCache();
			setCellDimensions({ widthPx: 9, heightPx: 18 });
		}
	});

	it("leaves an uncovered Kitty block and text rows untouched", async () => {
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		setCellDimensions({ widthPx: 10, heightPx: 10 });
		try {
			const terminal = new LoggingVirtualTerminal(40, 12);
			const tui: TUI = new TuiMainScreen(terminal);
			const component = new TestComponent();
			tui.addChild(component);
			const above = nativeAnchor(6161, 3, 2, 2);
			const below = nativeAnchor(7171, 4, 2, 2);
			component.lines = [above, "", "text", below, "", "tail"];
			tui.start();
			await terminal.waitForRender();
			terminal.clearWrites();

			const overlay = new TestComponent();
			overlay.lines = ["MODAL"];
			const handle = tui.showOverlay(overlay, { row: 3, col: 0, width: 10 });
			tui.renderNow();
			await terminal.waitForRender();
			const covered = terminal.getWrites();
			assert.ok(covered.includes(deleteKittyImagePlacement(7171, 4)), "the covered block yields its placement");
			assert.ok(!covered.includes(deleteKittyImage(6161)), "the untouched block above is never deleted");
			assert.ok(!covered.includes(deleteKittyImagePlacement(6161, 3)), "the untouched block above is never touched");
			assert.ok(!covered.includes(above), "the untouched block above is not repainted");
			assert.ok(covered.includes("MODAL"), "the overlay itself is painted");

			handle.hide();
			terminal.clearWrites();
			tui.renderNow();
			await terminal.waitForRender();
			assert.ok(!terminal.getWrites().includes(deleteKittyImage(6161)), "closing never touches the far block");
			tui.stop();
		} finally {
			resetCapabilitiesCache();
			setCellDimensions({ widthPx: 9, heightPx: 18 });
		}
	});

	it("restores an above-viewport placement anchored beyond the registered image height", async () => {
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		setCellDimensions({ widthPx: 10, heightPx: 10 });
		try {
			const terminal = new LoggingVirtualTerminal(40, 5);
			const tui: TUI = new TuiMainScreen(terminal);
			const component = new TestComponent();
			tui.addChild(component);
			const gap = getMaxKittyImageRows() + 1;
			const rows = gap + 1;
			const image = encodeKitty("AAAA", { columns: 2, rows, imageId: 96, moveCursor: false });
			component.lines = [
				image,
				...Array.from({ length: gap - 1 }, () => ""),
				"",
				"viewport 1",
				"viewport 2",
				"viewport 3",
				"viewport 4",
			];
			tui.start();
			await terminal.waitForRender();

			const overlay = new TestComponent();
			overlay.lines = ["MODAL"];
			terminal.clearWrites();
			const handle = tui.showOverlay(overlay, { row: 0, col: 0, width: 10 });
			tui.renderNow();
			await terminal.waitForRender();
			assert.ok(!terminal.getWrites().includes(image), "the overlay hides the image that reaches its row");

			handle.hide();
			terminal.clearWrites();
			tui.renderNow();
			await terminal.waitForRender();
			assert.ok(terminal.getWrites().includes(image), "the image is drawn again once the overlay closes");
			tui.stop();
		} finally {
			resetCapabilitiesCache();
			setCellDimensions({ widthPx: 9, heightPx: 18 });
		}
	});

	it("a preempted native `a=p` placement is removed by placement only", async () => {
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		setCellDimensions({ widthPx: 10, heightPx: 10 });
		try {
			const terminal = new LoggingVirtualTerminal(40, 10);
			const tui: TUI = new TuiMainScreen(terminal);
			const component = new TestComponent();
			tui.addChild(component);
			const anchor = nativeAnchor(8181, 8, 2, 2);
			component.lines = ["top", anchor, "", "bottom"];
			tui.start();
			await terminal.waitForRender();
			terminal.clearWrites();

			const overlay = new TestComponent();
			overlay.lines = ["MODAL"];
			const handle = tui.showOverlay(overlay, { row: 1, col: 0, width: 10 });
			tui.renderNow();
			await terminal.waitForRender();
			const covered = terminal.getWrites();
			assert.ok(
				covered.includes(deleteKittyImagePlacement(8181, 8)),
				"a preempted a=p placement is removed without freeing its data",
			);
			assert.ok(!covered.includes(deleteKittyImage(8181)), "a preempted a=p placement never frees its data");

			handle.hide();
			terminal.clearWrites();
			tui.renderNow();
			await terminal.waitForRender();
			assert.ok(terminal.getWrites().includes(anchor), "the same placement returns after close");
			tui.stop();
		} finally {
			resetCapabilitiesCache();
			setCellDimensions({ widthPx: 9, heightPx: 18 });
		}
	});

	it("removes only the covered placement when one image id has several placements", async () => {
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		setCellDimensions({ widthPx: 10, heightPx: 10 });
		try {
			const terminal = new LoggingVirtualTerminal(40, 12);
			const tui: TUI = new TuiMainScreen(terminal);
			const component = new TestComponent();
			tui.addChild(component);
			const coveredAnchor = nativeAnchor(101, 1, 2, 2);
			const siblingAnchor = nativeAnchor(101, 2, 2, 2);
			component.lines = ["top", coveredAnchor, "", "mid", siblingAnchor, "", "bottom"];
			tui.start();
			await terminal.waitForRender();
			terminal.clearWrites();

			// The overlay covers only the first placement; the sibling placement of
			// the SAME image id must keep painting.
			const overlay = new TestComponent();
			overlay.lines = ["MODAL"];
			const handle = tui.showOverlay(overlay, { row: 1, col: 0, width: 10 });
			tui.renderNow();
			await terminal.waitForRender();
			const covered = terminal.getWrites();
			assert.ok(
				covered.includes(deleteKittyImagePlacement(101, 1)),
				"only the covered placement is removed, addressed by its placement id",
			);
			assert.ok(!covered.includes(deleteKittyImagePlacement(101)), "no image-wide placement delete is emitted");
			assert.ok(!covered.includes(deleteKittyImage(101)), "no placement of the image frees its data");
			// The unchanged sibling may be re-drawn by the screen's existing render
			// range, but it must never be left deleted: any delete of it is followed
			// by its own placement again in the SAME frame.
			const siblingDelete = covered.indexOf(deleteKittyImagePlacement(101, 2));
			if (siblingDelete !== -1) {
				assert.ok(
					covered.indexOf(siblingAnchor) > siblingDelete,
					"the sibling placement is re-placed after its scoped delete",
				);
			}
			assert.ok(
				!covered.includes("\x1b_Ga=d,d=I") && !covered.includes("\x1b_Ga=d,d=A"),
				"no destructive delete reaches the wire",
			);

			handle.hide();
			terminal.clearWrites();
			tui.renderNow();
			await terminal.waitForRender();
			assert.ok(terminal.getWrites().includes(coveredAnchor), "the covered placement returns after close");
			tui.stop();
		} finally {
			resetCapabilitiesCache();
			setCellDimensions({ widthPx: 9, heightPx: 18 });
		}
	});

	it("a native placement without a placement id keeps its pre-existing behaviour", async () => {
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		setCellDimensions({ widthPx: 10, heightPx: 10 });
		try {
			const terminal = new LoggingVirtualTerminal(40, 10);
			const tui: TUI = new TuiMainScreen(terminal);
			const component = new TestComponent();
			tui.addChild(component);
			tui.start();
			await terminal.waitForRender();
			const anchors = [
				"\x1b_Ga=p,i=71717,c=2,r=2,C=1,q=2;\x1b\\", // no p key
				"\x1b_Ga=p,i=71717,p=0,c=2,r=2,C=1,q=2;\x1b\\", // p=0 is the same "no explicit placement id"
			];
			for (const anchor of anchors) {
				component.lines = ["top", anchor, "", "bottom"];
				tui.renderNow();
				await terminal.waitForRender();
				terminal.clearWrites();

				const overlay = new TestComponent();
				overlay.lines = ["MODAL"];
				const handle = tui.showOverlay(overlay, { row: 1, col: 0, width: 10 });
				tui.renderNow();
				await terminal.waitForRender();
				const covered = terminal.getWrites();
				// No positive placement id means the Screen cannot address that exact
				// placement: it must not yield the block nor widen any deletion.
				assert.ok(!covered.includes("\x1b_G"), "no image command is emitted for an unaddressable placement");
				assert.ok(!covered.includes("MODAL"), "the pre-existing image-line behaviour is unchanged");
				handle.hide();
				tui.renderNow();
				await terminal.waitForRender();
			}
			tui.stop();
		} finally {
			resetCapabilitiesCache();
			setCellDimensions({ widthPx: 9, heightPx: 18 });
		}
	});

	it("a changed a=p line keeps its data only while the same placement is still shown", async () => {
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		setCellDimensions({ widthPx: 10, heightPx: 10 });
		try {
			const terminal = new LoggingVirtualTerminal(40, 10);
			const tui: TUI = new TuiMainScreen(terminal);
			const component = new TestComponent();
			tui.addChild(component);
			component.lines = ["top", nativeAnchor(9191, 9, 2, 2), "", "bottom"];
			tui.start();
			await terminal.waitForRender();
			terminal.clearWrites();

			// Same image id AND placement id: the block is re-placed by this frame, so
			// the old placement is removed without freeing the data.
			const resized = nativeAnchor(9191, 9, 3, 2);
			component.lines = ["top", resized, "", "bottom"];
			tui.renderNow();
			await terminal.waitForRender();
			const changed = terminal.getWrites();
			assert.ok(changed.includes(deleteKittyImagePlacement(9191, 9)), "the re-shown placement is removed by placement only");
			assert.ok(!changed.includes(deleteKittyImage(9191)), "a re-shown placement never frees its data");
			assert.ok(changed.includes(resized), "the placement is drawn again in the same frame");

			// The placement is genuinely gone: its data is freed as before.
			terminal.clearWrites();
			component.lines = ["top", "", "", "bottom"];
			tui.renderNow();
			await terminal.waitForRender();
			assert.ok(terminal.getWrites().includes(deleteKittyImage(9191)), "a removed placement keeps the hard delete");
			tui.stop();
		} finally {
			resetCapabilitiesCache();
			setCellDimensions({ widthPx: 9, heightPx: 18 });
		}
	});

	it("a legacy transmit-and-display line follows the same visual preemption", async () => {
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		setCellDimensions({ widthPx: 10, heightPx: 10 });
		try {
			const terminal = new LoggingVirtualTerminal(40, 10);
			const tui: TUI = new TuiMainScreen(terminal);
			const component = new TestComponent();
			tui.addChild(component);
			const image = new Image(
				"AAAA",
				"image/png",
				{ fallbackColor: (value) => value },
				{ maxWidthCells: 3 },
				{ widthPx: 30, heightPx: 30 },
			);
			const imageLines = image.render(40);
			const imageId = image.getImageId();
			assert.ok(imageId !== undefined, "the legacy Image allocates its own id");
			const anchor = imageLines[0]!;
			assert.ok(anchor.includes("a=T"), "the vendored Image paints a transmit-and-display command");
			component.lines = ["top", ...imageLines, "bottom"];
			tui.start();
			await terminal.waitForRender();
			terminal.clearWrites();

			const overlay = new TestComponent();
			overlay.lines = ["MODAL"];
			const handle = tui.showOverlay(overlay, { row: 1 + imageLines.length - 1, col: 0, width: 10 });
			tui.renderNow();
			await terminal.waitForRender();
			const covered = terminal.getWrites();
			assert.ok(covered.includes(deleteKittyImage(imageId)), "the inline placement is deleted");
			assert.ok(!covered.includes(anchor), "the inline placement yields the frame");
			assert.ok(covered.includes("MODAL"), "the overlay is painted");
			assert.ok(
				terminal.getViewport()[imageLines.length]?.includes("MODAL"),
				"the overlay body row is readable",
			);

			handle.hide();
			terminal.clearWrites();
			tui.renderNow();
			await terminal.waitForRender();
			assert.ok(terminal.getWrites().includes(anchor), "the legacy placement returns after close");
			tui.stop();
		} finally {
			resetCapabilitiesCache();
			setCellDimensions({ widthPx: 9, heightPx: 18 });
		}
	});

	it("never classifies upload-only or virtual lines as native Kitty placements", async () => {
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		setCellDimensions({ widthPx: 10, heightPx: 10 });
		try {
			const terminal = new LoggingVirtualTerminal(40, 12);
			const tui: TUI = new TuiMainScreen(terminal);
			const component = new TestComponent();
			tui.addChild(component);
			const uploadOnly = "\x1b_Ga=t,f=100,i=8888,q=2;AAAA\x1b\\";
			const virtual = "\x1b_Ga=p,U=1,q=2,i=9999,p=5,c=2,r=1;\x1b\\";
			const iterm = "\x1b]1337;File=inline=1;AAAA\x07";
			component.lines = ["top", uploadOnly, virtual, iterm, "bottom"];
			tui.start();
			await terminal.waitForRender();
			terminal.clearWrites();

			// The overlay spans the whole band, so the frame rewrites every one of
			// these rows and a wrongly classified line could not hide behind the diff.
			const overlay = new TestComponent();
			overlay.lines = ["MODAL", "MODAL", "MODAL", "MODAL"];
			const handle = tui.showOverlay(overlay, { row: 0, col: 0, width: 10 });
			tui.renderNow();
			await terminal.waitForRender();
			const covered = terminal.getWrites();
			// A writer-level delete for any image line inside the changed range is the
			// screen's pre-existing behaviour; the discriminator here is that these
			// lines keep their exact bytes instead of yielding the frame.
			assert.ok(covered.includes(uploadOnly), "the upload-only line keeps its exact bytes");
			assert.ok(covered.includes(virtual), "the virtual placement keeps its exact bytes");
			// iTerm2 overlay preemption is delegated to U1 #12109 (row+column strip).
			assert.ok(!covered.includes(iterm), "the covered iTerm2 anchor yields its row");
			assert.ok(terminal.getViewport()[3]?.includes("MODAL"), "the overlay wins the iTerm2 anchor row");
			assert.ok(
				[1, 2].every((row) => !terminal.getViewport()[row]?.includes("MODAL")),
				"upload-only and virtual rows keep their existing character-driven behaviour",
			);
			assert.ok(!covered.includes("\x1b[3J"), "no scrollback clear");

			handle.hide();
			terminal.clearWrites();
			tui.renderNow();
			await terminal.waitForRender();
			tui.stop();
		} finally {
			resetCapabilitiesCache();
			setCellDimensions({ widthPx: 9, heightPx: 18 });
		}
	});

	it("emits no image APC when the overlay is absent, hidden or zero-height", async () => {
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		setCellDimensions({ widthPx: 10, heightPx: 10 });
		try {
			const terminal = new LoggingVirtualTerminal(40, 10);
			const tui: TUI = new TuiMainScreen(terminal);
			const component = new TestComponent();
			tui.addChild(component);
			const anchor = nativeAnchor(3131, 7, 2, 2);
			component.lines = ["top", anchor, "", "bottom"];
			tui.start();
			await terminal.waitForRender();
			const anchored = terminal.getWrites();
			assert.ok(anchored.includes(anchor), "the placement paints when no overlay exists");

			// A zero-height overlay covers no row: the block must not yield.
			terminal.clearWrites();
			const empty = new TestComponent();
			empty.lines = [];
			const emptyHandle = tui.showOverlay(empty, { row: 1, col: 0, width: 10 });
			tui.renderNow();
			await terminal.waitForRender();
			assert.ok(!terminal.getWrites().includes("\x1b_G"), "a zero-height overlay emits no Kitty APC at all");
			assert.ok(!terminal.getWrites().includes(deleteKittyImage(3131)), "a zero-height overlay deletes nothing");
			assert.ok(!terminal.getWrites().includes("\x1b[2J"), "a zero-height overlay clears no screen");
			assert.ok(!terminal.getWrites().includes("\x1b[3J"), "a zero-height overlay clears no scrollback");
			emptyHandle.hide();

			// A hidden overlay with real content is invisible: same rule.
			terminal.clearWrites();
			const hidden = new TestComponent();
			hidden.lines = ["MODAL"];
			const hiddenHandle = tui.showOverlay(hidden, { row: 1, col: 0, width: 10 });
			hiddenHandle.setHidden(true);
			tui.renderNow();
			await terminal.waitForRender();
			assert.ok(!terminal.getWrites().includes("\x1b_G"), "a hidden overlay emits no Kitty APC at all");
			assert.ok(!terminal.getWrites().includes(deleteKittyImage(3131)), "a hidden overlay deletes nothing");
			assert.ok(!terminal.getWrites().includes("MODAL"), "a hidden overlay paints nothing");
			assert.ok(!terminal.getWrites().includes("\x1b[2J"), "a hidden overlay clears no screen");
			assert.ok(!terminal.getWrites().includes("\x1b[3J"), "a hidden overlay clears no scrollback");
			hiddenHandle.hide();

			// A frame with no overlay at all keeps the original bytes.
			terminal.clearWrites();
			tui.renderNow();
			await terminal.waitForRender();
			assert.ok(!terminal.getWrites().includes("\x1b_G"), "an unoverlaid frame emits no extra Kitty APC");
			assert.ok(!terminal.getWrites().includes("\x1b[2J"), "an unoverlaid frame clears nothing");
			assert.ok(!terminal.getWrites().includes("\x1b[3J"), "an unoverlaid frame clears no scrollback");
			tui.stop();
		} finally {
			resetCapabilitiesCache();
			setCellDimensions({ widthPx: 9, heightPx: 18 });
		}
	});

	it("renders a visible overlay once per frame and emits no destructive clear", async () => {
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		setCellDimensions({ widthPx: 10, heightPx: 10 });
		try {
			const terminal = new LoggingVirtualTerminal(40, 10);
			const tui: TUI = new TuiMainScreen(terminal);
			const component = new TestComponent();
			tui.addChild(component);
			component.lines = ["top", nativeAnchor(1212, 6, 2, 2), "", "bottom"];
			tui.start();
			await terminal.waitForRender();
			terminal.clearWrites();

			let renders = 0;
			const overlay: Component = {
				render: () => {
					renders += 1;
					return ["MODAL"];
				},
				invalidate: () => {},
			};
			const handle = tui.showOverlay(overlay, { row: 1, col: 0, width: 10 });
			let before = renders;
			tui.renderNow();
			assert.equal(renders - before, 1, "one frame renders the overlay exactly once");
			await terminal.waitForRender();

			before = renders;
			tui.renderNow();
			assert.equal(renders - before, 1, "a repeated frame still renders it exactly once");
			await terminal.waitForRender();

			handle.hide();
			before = renders;
			tui.renderNow();
			assert.equal(renders - before, 0, "a hidden overlay is not rendered");
			await terminal.waitForRender();
			assert.ok(!terminal.getWrites().includes("\x1b[3J"), "opening and closing never clear scrollback");
			assert.ok(!terminal.getWrites().includes("\x1b[2J"), "opening and closing never clear the screen");
			tui.stop();
		} finally {
			resetCapabilitiesCache();
			setCellDimensions({ widthPx: 9, heightPx: 18 });
		}
	});

	it("keeps a re-placed a=p placement's data resident through a full redraw", async () => {
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		setCellDimensions({ widthPx: 10, heightPx: 10 });
		try {
			const terminal = new LoggingVirtualTerminal(40, 10);
			const tui: TUI = new TuiMainScreen(terminal);
			const component = new TestComponent();
			tui.addChild(component);
			const anchor = nativeAnchor(8282, 12, 2, 2);
			component.lines = ["top", anchor, "", "bottom"];
			tui.start();
			await terminal.waitForRender();
			terminal.clearWrites();

			// A width change takes the fullRender(true) path.
			terminal.resize(32, 10);
			await terminal.waitForRender();
			const redrawn = terminal.getWrites();
			assert.ok(
				redrawn.includes(deleteKittyImagePlacement(8282, 12)),
				"fullRender(true) removes the re-placed a=p placement without freeing its data",
			);
			assert.ok(
				!redrawn.includes(deleteKittyImage(8282)),
				"fullRender(true) must not issue a data-free delete for a re-placed a=p placement",
			);
			assert.ok(redrawn.includes(anchor), "the same placement is written again in the same frame");
			tui.stop();
		} finally {
			resetCapabilitiesCache();
			setCellDimensions({ widthPx: 9, heightPx: 18 });
		}
	});

	it("keeps a re-placed a=p placement's data through a forced full redraw after the previous lines reset", async () => {
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		setCellDimensions({ widthPx: 10, heightPx: 10 });
		try {
			const terminal = new LoggingVirtualTerminal(40, 10);
			const tui: TUI = new TuiMainScreen(terminal);
			const component = new TestComponent();
			tui.addChild(component);
			const anchor = nativeAnchor(8383, 13, 2, 2);
			component.lines = ["top", anchor, "", "bottom"];
			tui.start();
			await terminal.waitForRender();
			terminal.clearWrites();

			// requestRender(true) resets previousLines (keeping only the previous
			// image ids) while the new frame still re-places the same a=p anchor.
			tui.requestRender(true);
			await terminal.waitForRender();
			const redrawn = terminal.getWrites();
			assert.ok(
				!redrawn.includes(deleteKittyImage(8383)),
				"a forced full redraw must not free a re-placed a=p payload",
			);
			assert.ok(
				redrawn.includes(deleteKittyImagePlacement(8383)),
				"the old placements are removed by image id without freeing data",
			);
			assert.ok(redrawn.includes(anchor), "the same placement is written again");
			tui.stop();
		} finally {
			resetCapabilitiesCache();
			setCellDimensions({ widthPx: 9, heightPx: 18 });
		}
	});

	it("keeps a p-less a=p placement's data on a width-change full redraw", async () => {
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		setCellDimensions({ widthPx: 10, heightPx: 10 });
		try {
			const terminal = new LoggingVirtualTerminal(40, 10);
			const tui: TUI = new TuiMainScreen(terminal);
			const component = new TestComponent();
			tui.addChild(component);
			const anchor = "\x1b_Ga=p,i=9393,c=2,r=2,C=1,q=2;\x1b\\";
			component.lines = ["top", anchor, "", "bottom"];
			tui.start();
			await terminal.waitForRender();
			terminal.clearWrites();

			terminal.resize(32, 10);
			await terminal.waitForRender();
			const redrawn = terminal.getWrites();
			assert.ok(!redrawn.includes(deleteKittyImage(9393)), "a p-less re-placed a=p placement keeps its data");
			assert.ok(
				redrawn.includes(deleteKittyImagePlacement(9393)),
				"a p-less re-placed placement is removed without freeing its data",
			);
			assert.ok(redrawn.includes(anchor), "the same placement is written again");
			tui.stop();
		} finally {
			resetCapabilitiesCache();
			setCellDimensions({ widthPx: 9, heightPx: 18 });
		}
	});

	it("removes a removed sibling placement by id while the same image id stays resident (differential)", async () => {
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		setCellDimensions({ widthPx: 10, heightPx: 10 });
		try {
			const terminal = new LoggingVirtualTerminal(40, 12);
			const tui: TUI = new TuiMainScreen(terminal);
			const component = new TestComponent();
			tui.addChild(component);
			component.lines = [
				"top",
				nativeAnchor(5050, 1, 2, 2),
				"",
				"mid",
				nativeAnchor(5050, 2, 2, 2),
				"",
				"bottom",
			];
			tui.start();
			await terminal.waitForRender();
			terminal.clearWrites();

			// p=1 stays (changed geometry keeps it inside the differential range)
			// while its same-image sibling p=2 is removed from the next frame.
			const kept = nativeAnchor(5050, 1, 3, 2);
			component.lines = ["top", kept, "", "mid", "", "", "bottom"];
			tui.renderNow();
			await terminal.waitForRender();
			const changed = terminal.getWrites();
			assert.ok(
				changed.includes(deleteKittyImagePlacement(5050, 1)),
				"the retained placement is deleted by its own id",
			);
			assert.ok(
				changed.includes(deleteKittyImagePlacement(5050, 2)),
				"the removed sibling placement is deleted by its own id on the differential path",
			);
			assert.ok(!changed.includes(deleteKittyImage(5050)), "the retained image id keeps its data");
			assert.ok(changed.includes(kept), "the retained placement is written again");
			tui.stop();
		} finally {
			resetCapabilitiesCache();
			setCellDimensions({ widthPx: 9, heightPx: 18 });
		}
	});

	it("removes a removed sibling placement by id while the same image id stays resident on a full redraw", async () => {
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		setCellDimensions({ widthPx: 10, heightPx: 10 });
		try {
			const terminal = new LoggingVirtualTerminal(40, 12);
			const tui: TUI = new TuiMainScreen(terminal);
			const component = new TestComponent();
			tui.addChild(component);
			component.lines = [
				"top",
				nativeAnchor(5051, 1, 2, 2),
				"",
				"mid",
				nativeAnchor(5051, 2, 2, 2),
				"",
				"bottom",
			];
			tui.start();
			await terminal.waitForRender();
			terminal.clearWrites();

			const kept = nativeAnchor(5051, 1, 3, 2);
			component.lines = ["top", kept, "", "mid", "", "", "bottom"];
			terminal.resize(32, 12);
			await terminal.waitForRender();
			const redrawn = terminal.getWrites();
			assert.ok(redrawn.includes(deleteKittyImagePlacement(5051, 1)), "the retained placement is deleted by its own id");
			assert.ok(
				redrawn.includes(deleteKittyImagePlacement(5051, 2)),
				"the removed sibling placement is deleted by its own id on the full redraw",
			);
			assert.ok(!redrawn.includes(deleteKittyImage(5051)), "the retained image id keeps its data");
			assert.ok(redrawn.includes(kept), "the retained placement is written again");
			tui.stop();
		} finally {
			resetCapabilitiesCache();
			setCellDimensions({ widthPx: 9, heightPx: 18 });
		}
	});

	it("keeps an overlay-preempted a=p placement's data in a forced full redraw after the previous lines reset", async () => {
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		setCellDimensions({ widthPx: 10, heightPx: 10 });
		try {
			const terminal = new LoggingVirtualTerminal(40, 10);
			const tui: TUI = new TuiMainScreen(terminal);
			const component = new TestComponent();
			tui.addChild(component);
			const anchor = nativeAnchor(6060, 6, 2, 3);
			component.lines = ["top", anchor, "", "", "bottom"];
			tui.start();
			await terminal.waitForRender();
			terminal.clearWrites();

			const overlay = new TestComponent();
			overlay.lines = ["MODAL"];
			const handle = tui.showOverlay(overlay, { row: 1, col: 0, width: 10 });
			// A same-frame forced full redraw resets previousLines (previous image ids
			// survive) while the overlay preempted the a=p placement.
			tui.renderNow(true);
			await terminal.waitForRender();
			const covered = terminal.getWrites();
			assert.ok(
				covered.includes(deleteKittyImagePlacement(6060)),
				"the preempted placement is removed by placement only after the reset",
			);
			assert.ok(!covered.includes(deleteKittyImage(6060)), "the preempted placement never frees its data");
			assert.ok(covered.includes("MODAL"), "the overlay is painted");
			assert.ok(!covered.includes(anchor), "the preempted anchor is not re-emitted");
			handle.hide();
			tui.stop();
		} finally {
			resetCapabilitiesCache();
			setCellDimensions({ widthPx: 9, heightPx: 18 });
		}
	});

	it("preempts a native placement anchored above the viewport whose block still reaches it", async () => {
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		setCellDimensions({ widthPx: 10, heightPx: 10 });
		try {
			const terminal = new LoggingVirtualTerminal(40, 4);
			const tui: TUI = new TuiMainScreen(terminal);
			const component = new TestComponent();
			tui.addChild(component);
			const anchor = nativeAnchor(777, 1, 2, 4);
			// Six content rows with a four-row viewport: viewportStart = 2 and
			// the anchor at row 1 still paints viewport rows 0..2.
			component.lines = ["top", anchor, "", "", "", "tail"];
			tui.start();
			await terminal.waitForRender();
			terminal.clearWrites();

			const overlay = new TestComponent();
			overlay.lines = ["MODAL", "MODAL"];
			const handle = tui.showOverlay(overlay, { row: 0, col: 0, width: 10 });
			tui.renderNow();
			await terminal.waitForRender();
			const covered = terminal.getWrites();
			assert.ok(
				covered.includes(deleteKittyImagePlacement(777, 1)),
				"the off-screen-anchored placement is removed by placement only",
			);
			assert.ok(!covered.includes(deleteKittyImage(777)), "the protruding placement never frees its data");
			assert.ok(!covered.includes(anchor), "the protruding placement is not re-emitted over the overlay");
			assert.ok(terminal.getViewport()[0]?.includes("MODAL"), terminal.getViewport().join("\n"));
			assert.ok(terminal.getViewport()[1]?.includes("MODAL"), terminal.getViewport().join("\n"));

			handle.hide();
			terminal.clearWrites();
			tui.renderNow();
			await terminal.waitForRender();
			assert.ok(terminal.getWrites().includes(anchor), "the placement returns after the overlay closes");
			tui.stop();
		} finally {
			resetCapabilitiesCache();
			setCellDimensions({ widthPx: 9, heightPx: 18 });
		}
	});
});

describe("TUI Direct iTerm2 overlay preemption (X080)", () => {
	/** The fork Image renders `rows - 1` blank frame lines and an anchor whose
	 *  cursor-up prefix is the only height authority. */
	const iterm2Anchor = (rows: number): string =>
		`${rows > 1 ? `\x1b[${rows - 1}A` : ""}\x1b]1337;File=inline=1;size=4;width=2;height=auto:AAAA\x07`;

	it("yields the whole iTerm2 image when an overlay covers its body and restores it after close", async () => {
		setCapabilities({ images: "iterm2", trueColor: true, hyperlinks: false });
		setCellDimensions({ widthPx: 10, heightPx: 10 });
		try {
			const terminal = new LoggingVirtualTerminal(40, 10);
			const tui: TUI = new TuiMainScreen(terminal);
			const component = new TestComponent();
			tui.addChild(component);
			const anchor = iterm2Anchor(3);
			component.lines = ["top", "", "", anchor, "bottom"];
			tui.start();
			await terminal.waitForRender();
			assert.ok(terminal.getWrites().includes(anchor), "the image paints while nothing covers it");
			terminal.clearWrites();

			// The overlay lands on the block's TOP row; the anchor row stays outside it.
			const overlay = new TestComponent();
			overlay.lines = ["MODAL"];
			const handle = tui.showOverlay(overlay, { row: 1, col: 0, width: 10 });
			tui.renderNow();
			await terminal.waitForRender();
			const covered = terminal.getWrites();
			assert.ok(!covered.includes(anchor), "the covered block is not re-emitted in this frame");
			assert.ok(covered.includes("MODAL"), "the overlay text is painted");
			assert.ok(terminal.getViewport().some(line => line.includes("MODAL")), "the overlay wins the image body row");
			assert.ok(!terminal.getViewport().some(line => line.includes("1337")), "no row carries a stale image anchor");

			handle.hide();
			terminal.clearWrites();
			tui.renderNow();
			await terminal.waitForRender();
			assert.ok(terminal.getWrites().includes(anchor), "the same image returns after the overlay closes");
			tui.stop();
		} finally {
			resetCapabilitiesCache();
			setCellDimensions({ widthPx: 9, heightPx: 18 });
		}
	});
});

describe("TUI resize handling", () => {
	it("triggers full re-render when terminal height changes", async () => {
		await withEnv({ TERMUX_VERSION: undefined }, async () => {
			const terminal = new VirtualTerminal(40, 10);
			const tui: TUI = new TuiMainScreen(terminal);
			const component = new TestComponent();
			tui.addChild(component);

			component.lines = ["Line 0", "Line 1", "Line 2"];
			tui.start();
			await terminal.waitForRender();

			const initialRedraws = tui.fullRedraws;

			// Resize height
			terminal.resize(40, 15);
			await terminal.waitForRender();

			// Should have triggered a full redraw
			assert.ok(tui.fullRedraws > initialRedraws, "Height change should trigger full redraw");

			const viewport = terminal.getViewport();
			assert.ok(viewport[0]?.includes("Line 0"), "Content preserved after height change");

			tui.stop();
		});
	});

	it("skips full re-render on height changes in Termux", async () => {
		await withEnv({ TERMUX_VERSION: "1" }, async () => {
			const terminal = new LoggingVirtualTerminal(40, 10);
			const tui: TUI = new TuiMainScreen(terminal);
			const component = new TestComponent();
			tui.addChild(component);

			component.lines = Array.from({ length: 20 }, (_, i) => `Line ${i}`);
			tui.start();
			await terminal.waitForRender();
			terminal.clearWrites();

			const initialRedraws = tui.fullRedraws;
			for (const height of [15, 8, 14, 11]) {
				terminal.resize(40, height);
				await terminal.waitForRender();
			}

			assert.strictEqual(tui.fullRedraws, initialRedraws, "Height change should not trigger full redraw");
			assert.ok(!terminal.getWrites().includes("\x1b[2J"), "Height change should not clear the screen");
			assert.ok(!terminal.getWrites().includes("\x1b[3J"), "Height change should not clear scrollback");

			const viewport = terminal.getViewport();
			assert.ok(viewport.join("\n").includes("Line 19"), "Latest content remains visible after resize");

			tui.stop();
		});
	});

	it("triggers full re-render when terminal width changes", async () => {
		const terminal = new VirtualTerminal(40, 10);
		const tui: TUI = new TuiMainScreen(terminal);
		const component = new TestComponent();
		tui.addChild(component);

		component.lines = ["Line 0", "Line 1", "Line 2"];
		tui.start();
		await terminal.waitForRender();

		const initialRedraws = tui.fullRedraws;

		// Resize width
		terminal.resize(60, 10);
		await terminal.waitForRender();

		// Should have triggered a full redraw
		assert.ok(tui.fullRedraws > initialRedraws, "Width change should trigger full redraw");

		tui.stop();
	});
});

describe("TUI content shrinkage", () => {
	it("clears empty rows when content shrinks significantly", async () => {
		const terminal = new VirtualTerminal(40, 10);
		const tui: TUI = new TuiMainScreen(terminal);
		tui.setClearOnShrink(true); // Explicitly enable (may be disabled via env var)
		const component = new TestComponent();
		tui.addChild(component);

		// Start with many lines
		component.lines = ["Line 0", "Line 1", "Line 2", "Line 3", "Line 4", "Line 5"];
		tui.start();
		await terminal.waitForRender();

		const initialRedraws = tui.fullRedraws;

		// Shrink to fewer lines
		component.lines = ["Line 0", "Line 1"];
		tui.requestRender();
		await terminal.waitForRender();

		// Should have triggered a full redraw to clear empty rows
		assert.ok(tui.fullRedraws > initialRedraws, "Content shrinkage should trigger full redraw");

		const viewport = terminal.getViewport();
		assert.ok(viewport[0]?.includes("Line 0"), "First line preserved");
		assert.ok(viewport[1]?.includes("Line 1"), "Second line preserved");
		// Lines below should be empty (cleared)
		assert.strictEqual(viewport[2]?.trim(), "", "Line 2 should be cleared");
		assert.strictEqual(viewport[3]?.trim(), "", "Line 3 should be cleared");

		tui.stop();
	});

	it("handles shrink to single line", async () => {
		const terminal = new VirtualTerminal(40, 10);
		const tui: TUI = new TuiMainScreen(terminal);
		tui.setClearOnShrink(true); // Explicitly enable (may be disabled via env var)
		const component = new TestComponent();
		tui.addChild(component);

		component.lines = ["Line 0", "Line 1", "Line 2", "Line 3"];
		tui.start();
		await terminal.waitForRender();

		// Shrink to single line
		component.lines = ["Only line"];
		tui.requestRender();
		await terminal.waitForRender();

		const viewport = terminal.getViewport();
		assert.ok(viewport[0]?.includes("Only line"), "Single line rendered");
		assert.strictEqual(viewport[1]?.trim(), "", "Line 1 should be cleared");

		tui.stop();
	});

	it("handles shrink to empty", async () => {
		const terminal = new VirtualTerminal(40, 10);
		const tui: TUI = new TuiMainScreen(terminal);
		tui.setClearOnShrink(true); // Explicitly enable (may be disabled via env var)
		const component = new TestComponent();
		tui.addChild(component);

		component.lines = ["Line 0", "Line 1", "Line 2"];
		tui.start();
		await terminal.waitForRender();

		// Shrink to empty
		component.lines = [];
		tui.requestRender();
		await terminal.waitForRender();

		const viewport = terminal.getViewport();
		// All lines should be empty
		assert.strictEqual(viewport[0]?.trim(), "", "Line 0 should be cleared");
		assert.strictEqual(viewport[1]?.trim(), "", "Line 1 should be cleared");

		tui.stop();
	});
});

describe("TUI differential rendering", () => {
	it("tracks cursor correctly when content shrinks with unchanged remaining lines", async () => {
		const terminal = new VirtualTerminal(40, 10);
		const tui: TUI = new TuiMainScreen(terminal);
		const component = new TestComponent();
		tui.addChild(component);

		// Initial render: 5 identical lines
		component.lines = ["Line 0", "Line 1", "Line 2", "Line 3", "Line 4"];
		tui.start();
		await terminal.waitForRender();

		// Shrink to 3 lines, all identical to before (no content changes in remaining lines)
		component.lines = ["Line 0", "Line 1", "Line 2"];
		tui.requestRender();
		await terminal.waitForRender();

		// cursorRow should be 2 (last line of new content)
		// Verify by doing another render with a change on line 1
		component.lines = ["Line 0", "CHANGED", "Line 2"];
		tui.requestRender();
		await terminal.waitForRender();

		const viewport = terminal.getViewport();
		// Line 1 should show "CHANGED", proving cursor tracking was correct
		assert.ok(viewport[1]?.includes("CHANGED"), `Expected "CHANGED" on line 1, got: ${viewport[1]}`);

		tui.stop();
	});

	it("renders correctly when only a middle line changes (spinner case)", async () => {
		const terminal = new VirtualTerminal(40, 10);
		const tui: TUI = new TuiMainScreen(terminal);
		const component = new TestComponent();
		tui.addChild(component);

		// Initial render
		component.lines = ["Header", "Working...", "Footer"];
		tui.start();
		await terminal.waitForRender();

		// Simulate spinner animation - only middle line changes
		const spinnerFrames = ["|", "/", "-", "\\"];
		for (const frame of spinnerFrames) {
			component.lines = ["Header", `Working ${frame}`, "Footer"];
			tui.requestRender();
			await terminal.waitForRender();

			const viewport = terminal.getViewport();
			assert.ok(viewport[0]?.includes("Header"), `Header preserved: ${viewport[0]}`);
			assert.ok(viewport[1]?.includes(`Working ${frame}`), `Spinner updated: ${viewport[1]}`);
			assert.ok(viewport[2]?.includes("Footer"), `Footer preserved: ${viewport[2]}`);
		}

		tui.stop();
	});

	it("resets styles after each rendered line", async () => {
		const terminal = new VirtualTerminal(20, 6);
		const tui: TUI = new TuiMainScreen(terminal);
		const component = new TestComponent();
		tui.addChild(component);

		component.lines = ["\x1b[3mItalic", "Plain"];
		tui.start();
		await terminal.waitForRender();

		assert.strictEqual(getCellItalic(terminal, 1, 0), 0);
		tui.stop();
	});

	it("renders correctly when first line changes but rest stays same", async () => {
		const terminal = new VirtualTerminal(40, 10);
		const tui: TUI = new TuiMainScreen(terminal);
		const component = new TestComponent();
		tui.addChild(component);

		component.lines = ["Line 0", "Line 1", "Line 2", "Line 3"];
		tui.start();
		await terminal.waitForRender();

		// Change only first line
		component.lines = ["CHANGED", "Line 1", "Line 2", "Line 3"];
		tui.requestRender();
		await terminal.waitForRender();

		const viewport = terminal.getViewport();
		assert.ok(viewport[0]?.includes("CHANGED"), `First line changed: ${viewport[0]}`);
		assert.ok(viewport[1]?.includes("Line 1"), `Line 1 preserved: ${viewport[1]}`);
		assert.ok(viewport[2]?.includes("Line 2"), `Line 2 preserved: ${viewport[2]}`);
		assert.ok(viewport[3]?.includes("Line 3"), `Line 3 preserved: ${viewport[3]}`);

		tui.stop();
	});

	it("renders correctly when last line changes but rest stays same", async () => {
		const terminal = new VirtualTerminal(40, 10);
		const tui: TUI = new TuiMainScreen(terminal);
		const component = new TestComponent();
		tui.addChild(component);

		component.lines = ["Line 0", "Line 1", "Line 2", "Line 3"];
		tui.start();
		await terminal.waitForRender();

		// Change only last line
		component.lines = ["Line 0", "Line 1", "Line 2", "CHANGED"];
		tui.requestRender();
		await terminal.waitForRender();

		const viewport = terminal.getViewport();
		assert.ok(viewport[0]?.includes("Line 0"), `Line 0 preserved: ${viewport[0]}`);
		assert.ok(viewport[1]?.includes("Line 1"), `Line 1 preserved: ${viewport[1]}`);
		assert.ok(viewport[2]?.includes("Line 2"), `Line 2 preserved: ${viewport[2]}`);
		assert.ok(viewport[3]?.includes("CHANGED"), `Last line changed: ${viewport[3]}`);

		tui.stop();
	});

	it("renders correctly when multiple non-adjacent lines change", async () => {
		const terminal = new VirtualTerminal(40, 10);
		const tui: TUI = new TuiMainScreen(terminal);
		const component = new TestComponent();
		tui.addChild(component);

		component.lines = ["Line 0", "Line 1", "Line 2", "Line 3", "Line 4"];
		tui.start();
		await terminal.waitForRender();

		// Change lines 1 and 3, keep 0, 2, 4 the same
		component.lines = ["Line 0", "CHANGED 1", "Line 2", "CHANGED 3", "Line 4"];
		tui.requestRender();
		await terminal.waitForRender();

		const viewport = terminal.getViewport();
		assert.ok(viewport[0]?.includes("Line 0"), `Line 0 preserved: ${viewport[0]}`);
		assert.ok(viewport[1]?.includes("CHANGED 1"), `Line 1 changed: ${viewport[1]}`);
		assert.ok(viewport[2]?.includes("Line 2"), `Line 2 preserved: ${viewport[2]}`);
		assert.ok(viewport[3]?.includes("CHANGED 3"), `Line 3 changed: ${viewport[3]}`);
		assert.ok(viewport[4]?.includes("Line 4"), `Line 4 preserved: ${viewport[4]}`);

		tui.stop();
	});

	it("handles transition from content to empty and back to content", async () => {
		const terminal = new VirtualTerminal(40, 10);
		const tui: TUI = new TuiMainScreen(terminal);
		const component = new TestComponent();
		tui.addChild(component);

		// Start with content
		component.lines = ["Line 0", "Line 1", "Line 2"];
		tui.start();
		await terminal.waitForRender();

		let viewport = terminal.getViewport();
		assert.ok(viewport[0]?.includes("Line 0"), "Initial content rendered");

		// Clear to empty
		component.lines = [];
		tui.requestRender();
		await terminal.waitForRender();

		// Add content back - this should work correctly even after empty state
		component.lines = ["New Line 0", "New Line 1"];
		tui.requestRender();
		await terminal.waitForRender();

		viewport = terminal.getViewport();
		assert.ok(viewport[0]?.includes("New Line 0"), `New content rendered: ${viewport[0]}`);
		assert.ok(viewport[1]?.includes("New Line 1"), `New content line 1: ${viewport[1]}`);

		tui.stop();
	});

	it("full re-renders when deleted lines move the viewport upward", async () => {
		const terminal = new VirtualTerminal(20, 5);
		const tui: TUI = new TuiMainScreen(terminal);
		const component = new TestComponent();
		tui.addChild(component);

		component.lines = Array.from({ length: 12 }, (_, i) => `Line ${i}`);
		tui.start();
		await terminal.waitForRender();

		const initialRedraws = tui.fullRedraws;

		component.lines = Array.from({ length: 7 }, (_, i) => `Line ${i}`);
		tui.requestRender();
		await terminal.waitForRender();

		assert.ok(tui.fullRedraws > initialRedraws, "Shrink should trigger a full redraw");
		assert.deepStrictEqual(terminal.getViewport(), ["Line 2", "Line 3", "Line 4", "Line 5", "Line 6"]);

		tui.stop();
	});

	it("appends after a shrink without another full redraw once the viewport is reset", async () => {
		const terminal = new VirtualTerminal(20, 5);
		const tui: TUI = new TuiMainScreen(terminal);
		const component = new TestComponent();
		tui.addChild(component);

		component.lines = Array.from({ length: 8 }, (_, i) => `Line ${i}`);
		tui.start();
		await terminal.waitForRender();

		const initialRedraws = tui.fullRedraws;

		component.lines = ["Line 0", "Line 1"];
		tui.requestRender();
		await terminal.waitForRender();

		assert.ok(tui.fullRedraws > initialRedraws, "Shrink should reset the viewport with a full redraw");
		const redrawsAfterShrink = tui.fullRedraws;

		component.lines = ["Line 0", "Line 1", "Line 2"];
		tui.requestRender();
		await terminal.waitForRender();

		assert.strictEqual(tui.fullRedraws, redrawsAfterShrink, "Append should stay on the differential path");
		assert.deepStrictEqual(terminal.getViewport(), ["Line 0", "Line 1", "Line 2", "", ""]);

		tui.stop();
	});

	it("clears stale content when maxLinesRendered was inflated by a transient component", async () => {
		const terminal = new VirtualTerminal(40, 10);
		const tui: TUI = new TuiMainScreen(terminal);
		const chat = new TestComponent();
		const editor = new TestComponent();
		tui.addChild(chat);
		tui.addChild(editor);

		const longChat = Array.from({ length: 15 }, (_, i) => `Chat ${i}`);
		const shortChat = Array.from({ length: 12 }, (_, i) => `Chat ${i}`);
		const editorLines = ["Editor 0", "Editor 1", "Editor 2"];
		const selectorLines = Array.from({ length: 8 }, (_, i) => `Selector ${i}`);

		chat.lines = longChat;
		editor.lines = editorLines;
		tui.start();
		await terminal.waitForRender();

		editor.lines = selectorLines;
		tui.requestRender();
		await terminal.waitForRender();

		editor.lines = editorLines;
		tui.requestRender();
		await terminal.waitForRender();

		const redrawsBeforeSwitch = tui.fullRedraws;
		chat.lines = shortChat;
		tui.requestRender();
		await terminal.waitForRender();

		assert.ok(tui.fullRedraws > redrawsBeforeSwitch, "Branch switch should trigger a full redraw");

		const viewport = terminal.getViewport();
		for (let i = 0; i < 10; i++) {
			const line = viewport[i] ?? "";
			assert.ok(!line.includes("Chat 12"), `Stale "Chat 12" at viewport row ${i}`);
			assert.ok(!line.includes("Chat 13"), `Stale "Chat 13" at viewport row ${i}`);
			assert.ok(!line.includes("Chat 14"), `Stale "Chat 14" at viewport row ${i}`);
		}

		assert.deepStrictEqual(viewport, [
			"Chat 5",
			"Chat 6",
			"Chat 7",
			"Chat 8",
			"Chat 9",
			"Chat 10",
			"Chat 11",
			"Editor 0",
			"Editor 1",
			"Editor 2",
		]);

		tui.stop();
	});
});

/** Counts the lines made ready for the terminal per frame. */
class CountingTuiMainScreen extends TuiMainScreen {
	preparedLines = 0;

	protected override prepareTextLine(line: string): string {
		this.preparedLines += 1;
		return super.prepareTextLine(line);
	}
}

// #6665: a frame must not process every transcript line again.
describe("TUI line reuse", () => {
	it("reuses unchanged viewport rows and prepares only changed rows", async () => {
		const terminal = new LoggingVirtualTerminal(20, 5);
		const tui = new CountingTuiMainScreen(terminal);
		const component = new TestComponent();
		tui.addChild(component);
		component.lines = Array.from({ length: 30 }, (_, i) => `Line ${i}`);
		tui.start();
		await terminal.waitForRender();

		tui.preparedLines = 0;
		component.lines = [...component.lines.slice(0, 29), "Status"];
		tui.requestRender();
		await terminal.waitForRender();
		assert.strictEqual(tui.preparedLines, 1);
		assert.deepStrictEqual(terminal.getViewport(), ["Line 25", "Line 26", "Line 27", "Line 28", "Status"]);

		// A changed line above the screen is prepared again; X078 keeps the
		// committed scrollback untouched instead of forcing a full redraw.
		tui.preparedLines = 0;
		terminal.clearWrites();
		component.lines = ["Changed 0", ...component.lines.slice(1)];
		tui.requestRender();
		await terminal.waitForRender();
		assert.strictEqual(tui.preparedLines, 1);
		assert.ok(!terminal.getWrites().includes("\x1b[2J"), "an above-viewport change must not clear the screen");
		assert.ok(!terminal.getWrites().includes("\x1b[3J"), "an above-viewport change must not clear scrollback");

		tui.stop();
	});

	it("clears a removed trailing empty line and appends after it", async () => {
		const terminal = new LoggingVirtualTerminal(20, 5);
		const tui: TUI = new TuiMainScreen(terminal);
		const component = new TestComponent();
		tui.addChild(component);
		component.lines = ["top", "a", ""];
		tui.start();
		await terminal.waitForRender();

		// The removed row stores "" (lines are kept without their reset), so it must still count as changed.
		terminal.clearWrites();
		component.lines = ["top", "a"];
		tui.requestRender();
		await terminal.waitForRender();
		assert.ok(terminal.getWrites().includes("\x1b[2K"), "the removed row is cleared");
		component.lines = ["top", "a", "b"];
		tui.requestRender();
		await terminal.waitForRender();
		assert.deepStrictEqual(terminal.getViewport(), ["top", "a", "b", "", ""]);

		tui.stop();
	});

	it("resolves fake cursors on screen again when the hardware cursor setting changes", async () => {
		const terminal = new LoggingVirtualTerminal(20, 5);
		const tui: TUI = new TuiMainScreen(terminal);
		const input = new Input();
		input.setValue("abc");
		input.handleInput("\x01"); // Ctrl+A: the cursor on "a"
		const filler = new TestComponent();
		filler.lines = Array.from({ length: 10 }, (_, i) => `Line ${i}`);
		tui.addChild(filler);
		tui.addChild(input);
		tui.setFocus(input);
		tui.start();
		await terminal.waitForRender();
		tui.requestRender();
		await terminal.waitForRender();

		terminal.clearWrites();
		tui.setShowHardwareCursor(true);
		await terminal.waitForRender();
		assert.ok(terminal.getWrites().includes("> abc"), "the input row is drawn again without its fake cursor");
		assert.ok(!terminal.getWrites().includes("\x1b[7m"));

		tui.stop();
	});

	it("restores the rows an overlay covered once it closes", async () => {
		const terminal = new VirtualTerminal(20, 5);
		const tui: TUI = new TuiMainScreen(terminal);
		const component = new TestComponent();
		tui.addChild(component);
		component.lines = Array.from({ length: 30 }, (_, i) => `Line ${i}`);
		tui.start();
		await terminal.waitForRender();

		const overlay = new TestComponent();
		overlay.lines = ["OVERLAY"];
		const handle = tui.showOverlay(overlay, { width: 10, anchor: "top-left" });
		await terminal.waitForRender();
		assert.ok(terminal.getViewport()[0]?.startsWith("OVERLAY"));

		handle.hide();
		await terminal.waitForRender();
		assert.deepStrictEqual(terminal.getViewport(), ["Line 25", "Line 26", "Line 27", "Line 28", "Line 29"]);

		tui.stop();
	});

	it("draws an image again after an overlay hid it", async () => {
		const terminal = new LoggingVirtualTerminal(40, 5);
		const tui: TUI = new TuiMainScreen(terminal);
		const component = new TestComponent();
		tui.addChild(component);
		const reach = getMaxKittyImageRows() + 3;
		const image = encodeKitty("AAAA", { columns: 2, rows: reach, imageId: 93, moveCursor: false });
		component.lines = [image, "Line 1", "Line 2", "Line 3", "Line 4"];
		tui.start();
		await terminal.waitForRender();

		const overlay: Component = { render: () => ["OVERLAY"], invalidate: () => {} };
		const handle = tui.showOverlay(overlay, { width: 10, anchor: "top-left" });
		await terminal.waitForRender();
		assert.ok(!terminal.getViewport()[0]?.includes(image), "the overlay hides the covered image row");

		terminal.clearWrites();
		handle.hide();
		await terminal.waitForRender();
		assert.ok(terminal.getWrites().includes(image), "the image line is drawn again once the overlay closes");

		tui.stop();
	});

	it("redraws former image rows after restoring render state, also when they became empty", async () => {
		const terminal = new LoggingVirtualTerminal(40, 5);
		const first = new TuiMainScreen(terminal);
		const component = new TestComponent();
		first.addChild(component);
		component.lines = ["top", encodeKitty("AAAA", { columns: 2, rows: 1, imageId: 95, moveCursor: false })];
		first.start();
		await terminal.waitForRender();
		const state = first.captureRenderState();
		first.stop({ preserveScreen: true });

		const second = new TuiMainScreen(terminal);
		second.addChild(component);
		second.restoreRenderState(state);
		component.lines = ["top", ""];
		terminal.clearWrites();
		second.start();
		await terminal.waitForRender();
		assert.ok(terminal.getWrites().includes("\x1b[2K"), "the former image row is cleared");

		second.stop();
	});

	it("redraws restored image rows instead of reusing stale viewport inputs", async () => {
		const terminal = new LoggingVirtualTerminal(40, 5);
		const tui: TUI = new TuiMainScreen(terminal);
		const component = new TestComponent();
		tui.addChild(component);
		const image = encodeKitty("AAAA", { columns: 2, rows: 1, imageId: 97, moveCursor: false });
		component.lines = ["top", image];
		tui.start();
		await terminal.waitForRender();
		tui.restoreRenderState(tui.captureRenderState());
		terminal.clearWrites();
		tui.renderNow();
		await terminal.waitForRender();
		assert.ok(terminal.getWrites().includes(image), "the restored image row is prepared and redrawn");
		tui.stop();
	});

	it("deletes images of reused rows above the screen during full redraws", async () => {
		const terminal = new LoggingVirtualTerminal(40, 5);
		const tui: TUI = new TuiMainScreen(terminal);
		const component = new TestComponent();
		tui.addChild(component);
		const image = encodeKitty("AAAA", { columns: 2, rows: 1, imageId: 91, moveCursor: false });
		const lines = [image, ...Array.from({ length: 10 }, (_, i) => `Line ${i}`)];
		component.lines = lines;
		tui.start();
		await terminal.waitForRender();
		component.lines = [...lines.slice(0, 10), "Status"];
		tui.requestRender();
		await terminal.waitForRender();

		terminal.clearWrites();
		terminal.resize(50, 5);
		await terminal.waitForRender();
		assert.ok(terminal.getWrites().includes(deleteKittyImage(91)));

		tui.stop();
	});
});

describe("Container width clamp (dsh-pi-tui divergence X032)", () => {
	it("clamps non-positive widths to 1 before rendering children", () => {
		const container = new Container();
		const received: number[] = [];
		container.addChild({
			render(width: number): string[] {
				received.push(width);
				return [];
			},
			invalidate(): void {},
		});
		container.render(0);
		container.render(-3);
		container.render(5);
		assert.deepStrictEqual(received, [1, 1, 5]);
	});
});

describe("TUI overwide line handling (dsh-pi-tui divergence X033)", () => {
	it("truncates lines wider than the terminal instead of throwing", async () => {
		const terminal = new VirtualTerminal(4, 10);
		const tui = new TuiMainScreen(terminal);
		const component = new TestComponent();
		component.lines = ["ok"];
		tui.addChild(component);
		tui.start();
		await terminal.waitForRender();

		// Switch to overwide lines and re-render through the differential
		// path (this threw before the fix).
		component.lines = ["xxxxxxxxxx", "\x1b[31myyyyyyyyyy\x1b[0m", "你好世界"];
		tui.requestRender();
		await terminal.waitForRender();

		const viewport = terminal.getViewport();
		// With truncation each logical line occupies exactly one viewport
		// row; without it, xterm auto-wraps the overwide lines and shifts
		// the following rows, failing the exact assertions below.
		assert.strictEqual(viewport[0], "xxxx");
		assert.strictEqual(viewport[1], "yyyy");
		assert.strictEqual(viewport[2], "你好");
		assert.strictEqual(viewport[3], "");

		tui.stop();
	});

	it("appends the segment reset AFTER the truncation slice (styled leak regression)", async () => {
		// sliceByColumn drops trailing zero-width codes at the cut column,
		// so the truncation must run BEFORE applyLineResets — otherwise the
		// open foreground of a truncated styled line leaks into the rows
		// below. (dsh-pi-tui divergence X033.)
		const terminal = new LoggingVirtualTerminal(4, 10);
		const tui = new TuiMainScreen(terminal);
		const component = new TestComponent();
		component.lines = ["\x1b[31mxxxxxxxxxx\x1b[0m"];
		tui.addChild(component);
		tui.start();
		await terminal.waitForRender();
		terminal.clearWrites();
		component.lines = ["\x1b[31myyyyyyyyyy\x1b[0m"];
		tui.requestRender();
		await terminal.waitForRender();

		const writes = terminal.getWrites();
		const truncatedStyled = "\x1b[31myyyy";
		assert.ok(writes.includes(truncatedStyled), `missing truncated styled line in writes: ${JSON.stringify(writes)}`);
		// The full segment reset (\x1b[0m + OSC 8 close) must immediately
		// follow the truncated content — never the open foreground.
		const idx = writes.indexOf(truncatedStyled);
		assert.strictEqual(
			writes.slice(idx + truncatedStyled.length, idx + truncatedStyled.length + "\x1b[0m\x1b]8;;\x07".length),
			"\x1b[0m\x1b]8;;\x07",
			"the truncated line must carry its segment reset",
		);

		tui.stop();
	});
});

describe("Per-frame processed-line reuse (dsh-pi-tui divergence X035)", () => {
	it("keeps steady frames near-constant instead of reprocessing every line", () => {
		// Equal primitive rendered-line values hit the main-screen cache even
		// when a component returns a fresh array. Host transcript components
		// additionally keep arrays reference-stable as a separate render
		// optimization. Without the cache every spinner tick would re-normalize,
		// re-measure, and re-scan the whole transcript. The time budget below is
		// intentionally generous and only fails on an order-of-magnitude
		// regression; this test does not provide an uncached baseline.
		const terminal = new BoundedWriteTerminal();
		terminal.columns = 100;
		terminal.rows = 30;
		const tui = new TuiMainScreen(terminal);

		const lineCount = 10_000;
		const base: string[] = [];
		for (let i = 0; i < lineCount - 1; i++) {
			base.push(`\x1b[36m${String(i).padStart(6, " ")} ▸ streamed row ${i} with styled content\x1b[0m`);
		}
		let tick = 0;
		const component = {
			focused: false,
			render(_width: number): string[] {
				tick++;
				return [...base, `⠋ thinking ${tick}`];
			},
			invalidate(): void {},
		};
		tui.addChild(component);
		tui.setFocus(component);

		tui.renderNow();
		for (let i = 0; i < 10; i++) tui.renderNow();

		const start = performance.now();
		for (let i = 0; i < 10; i++) tui.renderNow();
		const elapsed = performance.now() - start;
		// 10 spinner-only frames over a 10k-line transcript must stay far
		// below 1.5 s (uncached preprocessing alone needs ~3.7 s here).
		assert.ok(
			elapsed < 1500,
			`steady-frame rendering regressed to full-transcript preprocessing (${elapsed.toFixed(0)} ms for 10 frames)`,
		);
		assert.ok(terminal.writes.some((write) => write.includes(`thinking ${tick}`)));

		tui.stop();
	});

	it("reuses the processed output for equal raw line values", async () => {
		const terminal = new LoggingVirtualTerminal(20, 10);
		const tui = new TuiMainScreen(terminal);
		const component = new TestComponent();
		// Same primitive string values every frame (a component render-cache hit).
		const stable = ["\x1b[31mstable row\x1b[0m", "plain row"];
		component.lines = [...stable];
		tui.addChild(component);
		tui.start();
		await terminal.waitForRender();
		terminal.clearWrites();

		// Identical primitive content, even through a rebuilt array: the differential path
		// must not write anything (neither the preprocessing nor the diff
		// loop may churn).
		component.lines = [...stable];
		tui.requestRender();
		await terminal.waitForRender();
		assert.strictEqual(terminal.getWrites(), "");

		tui.stop();
	});
});

describe("Main-screen final-row stop cleanup (dsh-pi-tui divergence X009)", () => {
	it("does not write a spacer when the hardware cursor is already on the final row", () => {
		const terminal = new BoundedWriteTerminal();
		const tui = new TestableMainScreen(terminal);
		tui.setStopState(["last rendered row"], 1);
		tui.invokeBeforeStop();
		assert.strictEqual(terminal.writes.join(""), "\r\n");
	});
});

describe("TUI fake cursor", () => {
	it("draws the focused fake cursor in reverse video and omits it when the hardware cursor is shown", async () => {
		const terminal = new LoggingVirtualTerminal(20, 5);
		const tui: TUI = new TuiMainScreen(terminal);
		const input = new Input();
		input.setValue("abc");
		input.handleInput("\x01"); // Ctrl+A: the cursor on "a"
		tui.addChild(input);
		tui.setFocus(input);
		tui.start();
		await terminal.waitForRender();
		assert.ok(terminal.getWrites().includes("> \x1b[7ma\x1b[27mbc"));

		terminal.clearWrites();
		tui.setShowHardwareCursor(true);
		await terminal.waitForRender();
		assert.ok(!terminal.getWrites().includes("\x1b[7m"));
		assert.ok(!terminal.getWrites().includes("\x1b_pi:"));

		tui.stop();
	});

	it("keeps the fake cursor of an unfocused input when the hardware cursor is shown", async () => {
		const terminal = new LoggingVirtualTerminal(20, 5);
		const tui: TUI = new TuiMainScreen(terminal, true);
		const input = new Input();
		input.setValue("abc");
		input.handleInput("\x01"); // Ctrl+A: the cursor on "a"
		tui.addChild(input);
		tui.start();
		await terminal.waitForRender();
		assert.ok(terminal.getWrites().includes("> \x1b[7ma\x1b[27mbc"));
		tui.stop();
	});

	it("omits the focused fake cursor when truncation dropped its end marker", async () => {
		const terminal = new LoggingVirtualTerminal(20, 5);
		const tui: TUI = new TuiMainScreen(terminal, true);
		const base = new TestComponent();
		base.lines = [sliceByColumn(`ab${CURSOR_MARKER}${renderFakeCursor("c")}def`, 0, 3, true)];
		tui.addChild(base);
		tui.start();
		await terminal.waitForRender();
		assert.ok(!terminal.getWrites().includes("\x1b[7m"));
		assert.ok(terminal.getWrites().endsWith("\x1b[3G"));
		tui.stop();
	});

	it("keeps the cursor when an overlay ends directly left of it", async () => {
		for (const showHardwareCursor of [false, true]) {
			const terminal = new LoggingVirtualTerminal(20, 5);
			const tui: TUI = new TuiMainScreen(terminal, showHardwareCursor);
			const base = new TestComponent();
			base.lines = [`abc${CURSOR_MARKER}${renderFakeCursor("d")}ef`];
			tui.addChild(base);
			const overlay = new TestComponent();
			overlay.lines = ["XXX"];
			tui.showOverlay(overlay, { row: 0, col: 0, width: 3 });
			tui.start();
			await terminal.waitForRender();

			const writes = terminal.getWrites();
			assert.ok(writes.includes("XXX"));
			assert.strictEqual(writes.includes("\x1b[7md"), !showHardwareCursor);
			// The hardware cursor is positioned at column 4 in both modes
			assert.ok(writes.endsWith("\x1b[4G"));
			tui.stop();
		}
	});
});

describe("Main-screen changes above the viewport (dsh-pi-tui divergence X078)", () => {
	const HISTORY_LINES = 29;
	const VIEWPORT_ROWS = 10;
	const TICKS = 20;

	function buildLines(spinner: string, viewportLast?: string): string[] {
		const lines = Array.from({ length: HISTORY_LINES }, (_, i) => `history ${i}`);
		lines.push(viewportLast ?? "history 29");
		lines[0] = spinner;
		return lines;
	}

	it("does not clear the screen or scrollback when only lines above the viewport change", async () => {
		const terminal = new LoggingVirtualTerminal(60, VIEWPORT_ROWS);
		const tui = new TuiMainScreen(terminal);
		const component = new TestComponent();
		tui.addChild(component);
		// 30 lines in a 10-row terminal: rows 0-19 are committed scrollback above
		// the viewport, rows 20-29 are the physical viewport.
		component.lines = buildLines("spinner 0");
		tui.start();
		await terminal.waitForRender();

		const redrawsBefore = tui.fullRedraws;
		terminal.clearWrites();
		for (let tick = 1; tick <= TICKS; tick++) {
			component.lines = buildLines(`spinner ${tick}`);
			tui.requestRender();
			await terminal.waitForRender();
		}

		assert.strictEqual(
			tui.fullRedraws,
			redrawsBefore,
			"an off-screen spinner tick must not force a full redraw",
		);
		const writes = terminal.getWrites();
		assert.ok(!writes.includes("\x1b[2J"), "off-screen changes must not clear the screen");
		assert.ok(!writes.includes("\x1b[3J"), "off-screen changes must not clear scrollback");
		const viewport = terminal.getViewport();
		assert.ok(
			viewport.some((line) => line.includes("history 29")),
			"the viewport content is unchanged",
		);
		tui.stop();
	});

	it("still repaints a real change inside the viewport", async () => {
		const terminal = new LoggingVirtualTerminal(60, VIEWPORT_ROWS);
		const tui = new TuiMainScreen(terminal);
		const component = new TestComponent();
		tui.addChild(component);
		component.lines = buildLines("spinner 0");
		tui.start();
		await terminal.waitForRender();

		const redrawsBefore = tui.fullRedraws;
		terminal.clearWrites();
		// Only the visible tail changes; the off-screen spinner keeps its text.
		component.lines = buildLines("spinner 0", "updated tail");
		tui.requestRender();
		await terminal.waitForRender();

		assert.strictEqual(tui.fullRedraws, redrawsBefore, "an in-viewport change must stay differential");
		const writes = terminal.getWrites();
		assert.ok(!writes.includes("\x1b[2J"), "an in-viewport change must not clear the screen");
		assert.ok(!writes.includes("\x1b[3J"), "an in-viewport change must not clear scrollback");
		const viewport = terminal.getViewport();
		assert.ok(
			viewport.some((line) => line.includes("updated tail")),
			"the changed viewport row is repainted",
		);
		tui.stop();
	});

	it("repaints a viewport change that accompanies an off-screen change without clearing", async () => {
		const terminal = new LoggingVirtualTerminal(60, VIEWPORT_ROWS);
		const tui = new TuiMainScreen(terminal);
		const component = new TestComponent();
		tui.addChild(component);
		component.lines = buildLines("spinner 0");
		tui.start();
		await terminal.waitForRender();

		const redrawsBefore = tui.fullRedraws;
		terminal.clearWrites();
		component.lines = buildLines("spinner 1", "updated tail");
		tui.requestRender();
		await terminal.waitForRender();
		const viewport = terminal.getViewport();
		assert.ok(
			viewport.some((line) => line.includes("updated tail")),
			"the changed viewport row is repainted even though row 0 also changed",
		);
		const writes = terminal.getWrites();
		assert.ok(!writes.includes("\x1b[2J"), "a mixed frame must not clear the screen");
		assert.ok(!writes.includes("\x1b[3J"), "a mixed frame must not clear scrollback");
		assert.strictEqual(tui.fullRedraws, redrawsBefore, "a mixed frame must stay differential");
		tui.stop();
	});

	it("full re-renders a shrink that would move the viewport up while a viewport row changed", async () => {
		// Witness for the second full-redraw disjunct (X078): without it, a shrink
		// whose changed rows stay inside the old viewport paints differentially
		// and leaves blank rows at the bottom instead of restoring the tail view.
		const terminal = new LoggingVirtualTerminal(20, 5);
		const tui = new TuiMainScreen(terminal);
		tui.setClearOnShrink(false); // the guard itself must trigger, not clearOnShrink
		const component = new TestComponent();
		tui.addChild(component);
		component.lines = Array.from({ length: 12 }, (_, i) => `Line ${i}`);
		tui.start();
		await terminal.waitForRender();

		const redrawsBefore = tui.fullRedraws;
		// 9 lines: rows 7-11 are deleted, row 8 changes INSIDE the old viewport
		// (7 = previous viewport top), so the clamped diff lands on the paint path.
		component.lines = [...Array.from({ length: 8 }, (_, i) => `Line ${i}`), "CHANGED 8"];
		tui.requestRender();
		await terminal.waitForRender();

		assert.ok(tui.fullRedraws > redrawsBefore, "a viewport-moving shrink must full-render");
		assert.deepStrictEqual(terminal.getViewport(), [
			"Line 4",
			"Line 5",
			"Line 6",
			"Line 7",
			"CHANGED 8",
		]);
		tui.stop();
	});

	it("full re-renders a pure tail deletion that would move the viewport up", async () => {
		const terminal = new LoggingVirtualTerminal(60, VIEWPORT_ROWS);
		const tui = new TuiMainScreen(terminal);
		tui.setClearOnShrink(false); // the viewport-move-up guard itself must fire
		const component = new TestComponent();
		tui.addChild(component);
		component.lines = Array.from({ length: 30 }, (_, i) => `Line ${i}`);
		tui.start();
		await terminal.waitForRender();

		const redrawsBefore = tui.fullRedraws;
		// Pure tail deletion: rows 0-24 are unchanged, rows 25-29 disappear. The
		// deleted-lines path must apply the same viewport-move-up rule as the
		// paint path, or the screen keeps rows 20-24 with blank rows below.
		component.lines = Array.from({ length: 25 }, (_, i) => `Line ${i}`);
		tui.requestRender();
		await terminal.waitForRender();

		assert.ok(tui.fullRedraws > redrawsBefore, "a viewport-moving pure deletion must full-render");
		assert.deepStrictEqual(terminal.getViewport(), [
			"Line 15",
			"Line 16",
			"Line 17",
			"Line 18",
			"Line 19",
			"Line 20",
			"Line 21",
			"Line 22",
			"Line 23",
			"Line 24",
		]);
		tui.stop();
	});

	it("keeps an off-screen kitty image in the cleanup record until a full render", async () => {
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		setCellDimensions({ widthPx: 10, heightPx: 10 });
		try {
			const kittyAnchor = (imageId: number): string =>
				`\x1b_Ga=p,i=${imageId},p=1,c=2,r=2,C=1,q=2;\x1b\\`;
			const terminal = new LoggingVirtualTerminal(60, VIEWPORT_ROWS);
			const tui = new TuiMainScreen(terminal);
			const component = new TestComponent();
			tui.addChild(component);
			const lines = Array.from({ length: 30 }, (_, i) => `history ${i}`);
			lines[0] = kittyAnchor(1); // image 1, above the viewport, committed
			lines[1] = "";
			component.lines = lines;
			tui.start();
			await terminal.waitForRender();

			// Row 0 swaps image 1 -> image 2 (off-screen) while a visible row
			// changes: the skipped swap must not touch the placed image, and the
			// cleanup record must keep it until a full render rewrites scrollback.
			const swapped = [...lines];
			swapped[0] = kittyAnchor(2);
			swapped[29] = "updated tail";
			component.lines = swapped;
			terminal.clearWrites();
			tui.requestRender();
			await terminal.waitForRender();

			const mixed = terminal.getWrites();
			assert.ok(!mixed.includes("\x1b[2J"), "the mixed frame must not clear the screen");
			assert.ok(!mixed.includes("\x1b[3J"), "the mixed frame must not clear scrollback");
			assert.ok(mixed.includes("updated tail"), "the visible change is painted");
			assert.ok(!mixed.includes(deleteKittyImage(1)), "the skipped swap never touches the placed image");

			// A later full render must delete the image the terminal still holds.
			terminal.clearWrites();
			terminal.resize(61, VIEWPORT_ROWS);
			await terminal.waitForRender();
			const full = terminal.getWrites();
			assert.ok(full.includes(deleteKittyImage(1)), "the full render deletes the still-placed image");
			assert.ok(full.includes(kittyAnchor(2)), "the full render paints the current image");
			tui.stop();
		} finally {
			resetCapabilitiesCache();
			setCellDimensions({ widthPx: 9, heightPx: 18 });
		}
	});
});
