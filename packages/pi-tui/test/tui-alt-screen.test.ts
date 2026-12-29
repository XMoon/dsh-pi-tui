import assert from "node:assert";
import { describe, it } from "node:test";
import {
	AltScreenSearchComponent,
	AltScreenSearchIndex,
	findAltScreenSearchMatches,
} from "../src/alt-screen-search.ts";
import { AltScreenSearchIndex as RootAltScreenSearchIndex } from "../src/index.ts";
import { Box } from "../src/components/box.ts";
import { Editor } from "../src/components/editor.ts";
import { Container, type Component, type OverlayHandle } from "../src/tui.ts";
import { Input } from "../src/components/input.ts";
import { HStack } from "../src/components/h-stack.ts";
import { Image } from "../src/components/image.ts";
import { MouseRegion } from "../src/components/mouse-region.ts";
import { ScrollView } from "../src/components/scroll-view.ts";
import { SelectList } from "../src/components/select-list.ts";
import { Text } from "../src/components/text.ts";
import { VStack } from "../src/components/v-stack.ts";
import { getKeybindings, KeybindingsManager, setKeybindings, TUI_KEYBINDINGS } from "../src/keybindings.ts";
import { getSelectionRowMetadata } from "../src/selection-row-metadata.ts";
import {
	encodeKitty,
	getCapabilities,
	hyperlink,
	registerKittyImageMetadata,
	resetCapabilitiesCache,
	setCapabilities,
	type SixelScreenFootprint,
	type SixelFrameRaster,
		type SixelScreenPort,
		type SixelVisibleCandidate,
} from "../src/terminal-image.ts";
import { CURSOR_MARKER, renderFakeCursor, type TuiMouseEvent } from "../src/tui.ts";
import { TuiAltScreen } from "../src/tui-alt-screen.ts";
import { stripTerminalSequences, visibleWidth } from "../src/utils.ts";
import { defaultEditorTheme } from "./test-themes.ts";
import { VirtualTerminal } from "./virtual-terminal.ts";

const OSC133_ZONE_START = "\x1b]133;A\x07";

class InputOverlay {
	focused = false;
	inputs: string[] = [];

	handleInput(data: string): void {
		this.inputs.push(data);
	}

	render(): string[] {
		return ["overlay"];
	}

	invalidate(): void {}
}

class RecordingTerminal extends VirtualTerminal {
	readonly events: Array<{ type: "write"; data: string } | { type: "start" } | { type: "stop" }> = [];

	override start(onInput: (data: string) => void, onResize: () => void): void {
		this.events.push({ type: "start" });
		super.start(onInput, onResize);
	}

	override write(data: string): void {
		this.events.push({ type: "write", data });
		super.write(data);
	}

	override stop(): void {
		this.events.push({ type: "stop" });
		super.stop();
	}
}

describe("TuiAltScreen", () => {
	it("does not leak cursor markers while selecting after the caret", async () => {
		const terminal = new RecordingTerminal(20, 4);
		const tui = new TuiAltScreen(terminal, undefined, undefined, { copyOnSelect: false });
		// Regression for #9257 and #9332: selection slicing must not duplicate cursor markers.
		tui.addChild({
			render: () => [`ab${CURSOR_MARKER}cdefghij`],
			invalidate() {},
		});

		tui.start();
		await terminal.waitForRender();
		const eventCount = terminal.events.length;

		terminal.sendInput("\x1b[<0;5;1M");
		terminal.sendInput("\x1b[<32;7;1M");
		await terminal.waitForRender();

		const output = terminal.events
			.slice(eventCount)
			.filter((event) => event.type === "write")
			.map((event) => event.data)
			.join("");
		assert.ok(output.includes("\x1b[7m"), "dragged text should be highlighted");
		assert.ok(!output.includes(CURSOR_MARKER), "internal cursor markers must not reach the terminal");
		terminal.sendInput("\x1b[<0;7;1m");
		tui.stop();
	});

	it("renders a terminal-height viewport and preserves manual scroll position", async () => {
		const terminal = new VirtualTerminal(20, 4);
		const tui = new TuiAltScreen(terminal);
		const text = new Text(Array.from({ length: 10 }, (_, index) => `line ${index + 1}`).join("\n"), 0, 0);
		tui.addChild(text);
		tui.start();
		await terminal.waitForRender();

		assert.deepStrictEqual(
			terminal.getViewport().map((line) => line.trimEnd()),
			["line 7", "line 8", "line 9", "line 10"],
		);
		assert.strictEqual(tui.isFollowingOutput, true);

		terminal.sendInput("\x1b[<64;1;1M");
		await terminal.waitForRender();
		assert.deepStrictEqual(
			terminal.getViewport().map((line) => line.trimEnd()),
			["line 6", "line 7", "line 8", "line 9"],
		);
		assert.strictEqual(tui.viewportTop, 5);
		assert.strictEqual(tui.isFollowingOutput, false);

		text.setText(Array.from({ length: 12 }, (_, index) => `line ${index + 1}`).join("\n"));
		tui.requestRender();
		await terminal.waitForRender();
		assert.deepStrictEqual(
			terminal.getViewport().map((line) => line.trimEnd()),
			["line 6", "line 7", "line 8", "line 9"],
		);

		tui.stop();
	});

	it("fires onFramePainted after each painted frame and exposes the painted box of mounted components (X054)", async () => {
		const terminal = new VirtualTerminal(30, 6);
		let paintedFrames = 0;
		const tui = new TuiAltScreen(terminal, undefined, undefined, {
			onFramePainted: () => {
				paintedFrames += 1;
			},
		});
		const header = new Text("header", 0, 0);
		const body = new Text("body line", 0, 0);
		tui.setLayoutRoot(
			new VStack([
				{ component: header, shrink: 0 },
				{ component: body, shrink: 0 },
			]),
		);
		tui.start();
		await terminal.waitForRender();
		assert.ok(paintedFrames >= 1, "onFramePainted must fire after the first painted frame");
		// The painted box reflects the ACTUAL committed layout (the frame
		// the user saw), not a re-measurement: the header's box is its
		// rendered height at the top of the screen.
		assert.deepStrictEqual(tui.getPaintedBox(header), { x: 0, y: 0, width: 30, height: 1 });
		assert.deepStrictEqual(tui.getPaintedBox(body), { x: 0, y: 1, width: 30, height: 1 });
		// A component that is not part of the layout has no painted box.
		assert.strictEqual(tui.getPaintedBox(new Text("unmounted", 0, 0)), undefined);
		// A repaint fires the callback again (the frame-completion boundary).
		const before = paintedFrames;
		tui.requestRender();
		await terminal.waitForRender();
		assert.ok(paintedFrames > before, "onFramePainted must fire on every painted frame");
		tui.stop();
	});

	it("shows a clickable jump-to-end indicator on the transcript's last row while scrolled up", async () => {
		const terminal = new VirtualTerminal(30, 6);
		const tui = new TuiAltScreen(terminal, undefined, undefined, {
			scrollToEndIndicator: () => "\x1b[7m ↓ Jump to end \x1b[27m",
		});
		const transcript = new ScrollView(
			new Text(Array.from({ length: 8 }, (_, index) => `line ${index + 1}`).join("\n"), 0, 0),
			{ follow: "end", primary: true },
		);
		tui.setLayoutRoot(
			new VStack([
				{ component: transcript, basis: 0, grow: 1, minSize: 1 },
				{ component: new Text("editor\nfooter", 0, 0), basis: "auto", minSize: 1 },
			]),
		);
		tui.start();
		await terminal.waitForRender();
		assert.ok(!terminal.getViewport().some((line) => line.includes("Jump to end")));

		terminal.sendInput("\x1b[<64;1;1M");
		await terminal.waitForRender();
		assert.strictEqual(transcript.isFollowingEnd, false);
		assert.strictEqual(terminal.getViewport()[3], "line 7  ↓ Jump to end         ");
		assert.strictEqual(terminal.getViewport()[4]?.trimEnd(), "editor");

		// Pressing next to the label starts a selection instead of jumping.
		terminal.sendInput("\x1b[<0;2;4M");
		terminal.sendInput("\x1b[<0;2;4m");
		await terminal.waitForRender();
		assert.strictEqual(transcript.isFollowingEnd, false);

		terminal.sendInput("\x1b[<0;15;4M");
		terminal.sendInput("\x1b[<0;15;4m");
		await terminal.waitForRender();
		assert.strictEqual(transcript.isFollowingEnd, true);
		assert.deepStrictEqual(
			terminal.getViewport().map((line) => line.trimEnd()),
			["line 5", "line 6", "line 7", "line 8", "editor", "footer"],
		);
		tui.stop();
	});

	it("keeps the jump-to-end indicator centered as the auto scrollbar hides and reappears", async () => {
		// Regression test for #9136: auto scrollbar visibility must not move the indicator.
		const terminal = new VirtualTerminal(80, 6);
		const label = " ↓ Jump to latest message · End ";
		const tui = new TuiAltScreen(terminal, undefined, undefined, {
			scrollToEndIndicator: () => label,
		});
		const transcript = new ScrollView(
			new Text(Array.from({ length: 20 }, (_, index) => `line ${index + 1}`).join("\n"), 0, 0),
			{ follow: "end", primary: true, scrollbar: "auto", scrollbarHideDelayMs: 0 },
		);
		tui.setLayoutRoot(transcript);
		tui.start();
		try {
			await terminal.waitForRender();

			// Scrolling over the track keeps the scrollbar visible until the pointer leaves.
			terminal.sendInput("\x1b[<64;80;1M");
			await terminal.waitForRender();
			assert.strictEqual(transcript.isScrollbarVisible, true);
			assert.strictEqual(transcript.isFollowingEnd, false);
			const scrollTop = transcript.scrollTop;
			const visibleColumn = terminal.getViewport()[5].indexOf(label);

			// Leaving the track lets the auto-hide timer expire without changing the content.
			terminal.sendInput("\x1b[<35;79;1M");
			await terminal.waitForRender();
			assert.strictEqual(transcript.isScrollbarVisible, false);
			assert.strictEqual(transcript.scrollTop, scrollTop);
			const hiddenColumn = terminal.getViewport()[5].indexOf(label);

			terminal.sendInput("\x1b[<35;80;1M");
			await terminal.waitForRender();
			assert.strictEqual(transcript.isScrollbarVisible, true);
			assert.strictEqual(transcript.scrollTop, scrollTop);
			const revealedColumn = terminal.getViewport()[5].indexOf(label);

			assert.deepStrictEqual([visibleColumn, hiddenColumn, revealedColumn], [24, 24, 24]);
		} finally {
			tui.stop();
		}
	});

	it("leaves the scrollbar visible and clickable when the jump-to-end indicator spans the transcript", async () => {
		// Regression coverage for #9136: centering must not paint or capture clicks over the scrollbar.
		const terminal = new VirtualTerminal(30, 6);
		const tui = new TuiAltScreen(terminal, undefined, undefined, {
			scrollToEndIndicator: () => "↓".repeat(30),
		});
		const transcript = new ScrollView(
			new Text(Array.from({ length: 12 }, (_, index) => `line ${index + 1}`).join("\n"), 0, 0),
			{ follow: "end", primary: true, scrollbar: "always" },
		);
		tui.setLayoutRoot(
			new VStack([
				{ component: transcript, basis: 0, grow: 1, minSize: 1 },
				{ component: new Text("editor\nfooter", 0, 0), basis: "auto", minSize: 1 },
			]),
		);
		tui.start();
		await terminal.waitForRender();

		terminal.sendInput("\x1b[<64;1;1M");
		await terminal.waitForRender();
		assert.strictEqual(transcript.isFollowingEnd, false);

		// The indicator must not intercept a press on the scrollbar's last column.
		assert.strictEqual(terminal.getViewport()[3], `${"↓".repeat(29)}┃`);
		terminal.sendInput("\x1b[<0;30;4M");
		terminal.sendInput("\x1b[<0;30;4m");
		await terminal.waitForRender();
		assert.strictEqual(transcript.isFollowingEnd, false);
		tui.stop();
	});

	it("never shows the jump-to-end indicator for a primary scroll view without follow-end", async () => {
		const terminal = new VirtualTerminal(30, 3);
		const tui = new TuiAltScreen(terminal, undefined, undefined, {
			scrollToEndIndicator: () => " ↓ Jump to end ",
		});
		const transcript = new ScrollView(new Text("one\ntwo\nthree\nfour\nfive", 0, 0), { primary: true });
		tui.setLayoutRoot(transcript);
		tui.start();
		await terminal.waitForRender();

		assert.strictEqual(transcript.isFollowingEnd, false);
		assert.ok(!terminal.getViewport().some((line) => line.includes("Jump to end")));
		tui.stop();
	});

	it("host-forces the jump-to-end indicator while the primary view already follows its end", async () => {
		const terminal = new VirtualTerminal(30, 6);
		const tui = new TuiAltScreen(terminal, undefined, undefined, {
			scrollToEndIndicator: () => " ↓ Jump to end ",
			shouldShowScrollToEndIndicator: () => true,
		});
		const transcript = new ScrollView(new Text("one\ntwo", 0, 0), { follow: "end", primary: true });
		tui.setLayoutRoot(
			new VStack([
				{ component: transcript, basis: 0, grow: 1, minSize: 1 },
				{ component: new Text("editor\nfooter", 0, 0), basis: "auto", minSize: 1 },
			]),
		);
		tui.start();
		await terminal.waitForRender();

		// The content fits, so the local view already follows its end — only the
		// host predicate can force the indicator.
		assert.strictEqual(transcript.isFollowingEnd, true);
		assert.ok(terminal.getViewport().some((line) => line.includes("Jump to end")));
		tui.stop();
	});

	it("never host-forces the indicator for a primary view without follow-end", async () => {
		const terminal = new VirtualTerminal(30, 3);
		const tui = new TuiAltScreen(terminal, undefined, undefined, {
			scrollToEndIndicator: () => " ↓ Jump to end ",
			shouldShowScrollToEndIndicator: () => true,
		});
		const transcript = new ScrollView(new Text("one\ntwo\nthree\nfour\nfive", 0, 0), { primary: true });
		tui.setLayoutRoot(transcript);
		tui.start();
		await terminal.waitForRender();

		assert.ok(!terminal.getViewport().some((line) => line.includes("Jump to end")));
		tui.stop();
	});

	it("does not consult the host indicator predicate without a configured indicator", async () => {
		const terminal = new VirtualTerminal(30, 3);
		let calls = 0;
		const tui = new TuiAltScreen(terminal, undefined, undefined, {
			shouldShowScrollToEndIndicator: () => {
				calls += 1;
				return true;
			},
		});
		const transcript = new ScrollView(new Text("one\ntwo\nthree\nfour\nfive", 0, 0), { primary: true });
		tui.setLayoutRoot(transcript);
		tui.start();
		await terminal.waitForRender();

		assert.strictEqual(calls, 0, "no indicator configured: the predicate must not be consulted");
		tui.stop();
	});

	it("does not consult the host indicator predicate for a primary view without follow-end", async () => {
		const terminal = new VirtualTerminal(30, 3);
		let calls = 0;
		const tui = new TuiAltScreen(terminal, undefined, undefined, {
			scrollToEndIndicator: () => " ↓ Jump to end ",
			shouldShowScrollToEndIndicator: () => {
				calls += 1;
				return true;
			},
		});
		const transcript = new ScrollView(new Text("one\ntwo\nthree\nfour\nfive", 0, 0), { primary: true });
		tui.setLayoutRoot(transcript);
		tui.start();
		await terminal.waitForRender();

		assert.strictEqual(calls, 0, "follow-end unsupported: the predicate must not be consulted");
		assert.ok(!terminal.getViewport().some((line) => line.includes("Jump to end")));
		tui.stop();
	});

	it("lets the host consume the jump-to-end click instead of scrolling locally", async () => {
		const terminal = new VirtualTerminal(30, 6);
		let handled = 0;
		const tui = new TuiAltScreen(terminal, undefined, undefined, {
			scrollToEndIndicator: () => " ↓ Jump to end ",
			onScrollToEndIndicator: () => {
				handled += 1;
				return true;
			},
		});
		const transcript = new ScrollView(
			new Text(Array.from({ length: 8 }, (_, index) => `line ${index + 1}`).join("\n"), 0, 0),
			{ follow: "end", primary: true },
		);
		tui.setLayoutRoot(
			new VStack([
				{ component: transcript, basis: 0, grow: 1, minSize: 1 },
				{ component: new Text("editor\nfooter", 0, 0), basis: "auto", minSize: 1 },
			]),
		);
		tui.start();
		await terminal.waitForRender();

		terminal.sendInput("\x1b[<64;1;1M");
		await terminal.waitForRender();
		assert.strictEqual(transcript.isFollowingEnd, false);

		terminal.sendInput("\x1b[<0;15;4M");
		terminal.sendInput("\x1b[<0;15;4m");
		await terminal.waitForRender();
		assert.strictEqual(handled, 1);
		// The host claimed the click: the local view must NOT scroll itself.
		assert.strictEqual(transcript.isFollowingEnd, false);
		tui.stop();
	});

	it("falls back to the local scroll when the host does not consume the jump-to-end click", async () => {
		const terminal = new VirtualTerminal(30, 6);
		const tui = new TuiAltScreen(terminal, undefined, undefined, {
			scrollToEndIndicator: () => " ↓ Jump to end ",
			onScrollToEndIndicator: () => false,
		});
		const transcript = new ScrollView(
			new Text(Array.from({ length: 8 }, (_, index) => `line ${index + 1}`).join("\n"), 0, 0),
			{ follow: "end", primary: true },
		);
		tui.setLayoutRoot(
			new VStack([
				{ component: transcript, basis: 0, grow: 1, minSize: 1 },
				{ component: new Text("editor\nfooter", 0, 0), basis: "auto", minSize: 1 },
			]),
		);
		tui.start();
		await terminal.waitForRender();

		terminal.sendInput("\x1b[<64;1;1M");
		await terminal.waitForRender();
		assert.strictEqual(transcript.isFollowingEnd, false);

		terminal.sendInput("\x1b[<0;15;4M");
		terminal.sendInput("\x1b[<0;15;4m");
		await terminal.waitForRender();
		assert.strictEqual(transcript.isFollowingEnd, true);
		tui.stop();
	});

	it("keeps an explicit dock fixed while the transcript scrolls", async () => {
		const terminal = new VirtualTerminal(20, 6);
		const tui = new TuiAltScreen(terminal);
		const transcriptText = new Text(Array.from({ length: 8 }, (_, index) => `line ${index + 1}`).join("\n"), 0, 0);
		const transcript = new ScrollView(transcriptText, { follow: "end", primary: true });
		const dock = new VStack([new Text("editor", 0, 0), new Text("footer", 0, 0)]);
		tui.setLayoutRoot(
			new VStack([
				{ component: transcript, basis: 0, grow: 1, minSize: 1 },
				{ component: dock, basis: "auto", minSize: 1 },
			]),
		);
		tui.start();
		await terminal.waitForRender();

		assert.deepStrictEqual(
			terminal.getViewport().map((line) => line.trimEnd()),
			["line 5", "line 6", "line 7", "line 8", "editor", "footer"],
		);

		// Wheel over the dock falls back to the primary transcript scroll view.
		terminal.sendInput("\x1b[<64;1;6M");
		await terminal.waitForRender();
		assert.deepStrictEqual(
			terminal.getViewport().map((line) => line.trimEnd()),
			["line 4", "line 5", "line 6", "line 7", "editor", "footer"],
		);
		assert.strictEqual(transcript.isFollowingEnd, false);

		transcriptText.setText(Array.from({ length: 10 }, (_, index) => `line ${index + 1}`).join("\n"));
		tui.requestRender();
		await terminal.waitForRender();
		assert.deepStrictEqual(
			terminal.getViewport().map((line) => line.trimEnd()),
			["line 4", "line 5", "line 6", "line 7", "editor", "footer"],
		);

		tui.scrollToBottom();
		await terminal.waitForRender();
		assert.deepStrictEqual(
			terminal.getViewport().map((line) => line.trimEnd()),
			["line 7", "line 8", "line 9", "line 10", "editor", "footer"],
		);
		tui.stop();
	});

	it("invalidates overlays with an explicit layout root", () => {
		const tui = new TuiAltScreen(new VirtualTerminal());
		const overlay = new Text("overlay", 0, 0);
		let invalidated = false;
		overlay.invalidate = () => {
			invalidated = true;
		};
		tui.setLayoutRoot(new Text("root", 0, 0));
		tui.showOverlay(overlay);

		tui.invalidate();

		assert.strictEqual(invalidated, true);
		tui.stop();
	});

	it("routes wheel input to the scroll view under the pointer", async () => {
		const terminal = new VirtualTerminal(20, 4);
		const tui = new TuiAltScreen(terminal);
		const left = new ScrollView(new Text("a1\na2\na3\na4\na5\na6\na7", 0, 0), {
			follow: "end",
			primary: true,
		});
		const right = new ScrollView(new Text("b1\nb2\nb3\nb4\nb5\nb6\nb7", 0, 0), { follow: "end" });
		tui.setLayoutRoot(
			new HStack([
				{ component: left, basis: 10, shrink: 0 },
				{ component: right, basis: 10, shrink: 0 },
			]),
		);
		tui.start();
		await terminal.waitForRender();

		terminal.sendInput("\x1b[<64;15;1M");
		await terminal.waitForRender();
		assert.strictEqual(left.scrollTop, 3);
		assert.strictEqual(right.scrollTop, 2);
		assert.deepStrictEqual(
			terminal.getViewport().map((line) => line.trimEnd()),
			["a4        b3", "a5        b4", "a6        b5", "a7        b6"],
		);
		tui.stop();
	});

	// #9549: re-rendering a long transcript on every wheel event saturated a core.
	it("scrolls without re-rendering components until content changes", async () => {
		const terminal = new VirtualTerminal(20, 4);
		const tui = new TuiAltScreen(terminal);
		const text = new Text(Array.from({ length: 10 }, (_, index) => `line ${index + 1}`).join("\n"), 0, 0);
		let renders = 0;
		const counted = {
			render: (width: number) => {
				renders += 1;
				return text.render(width);
			},
			invalidate: () => text.invalidate(),
		};
		tui.setLayoutRoot(new ScrollView(counted, { follow: "end", primary: true }));
		tui.start();
		await terminal.waitForRender();
		const initialRenders = renders;

		terminal.sendInput("\x1b[<64;1;1M");
		await terminal.waitForRender();
		tui.scrollBy(-1);
		await terminal.waitForRender();
		assert.strictEqual(renders, initialRenders);
		assert.deepStrictEqual(
			terminal.getViewport().map((line) => line.trimEnd()),
			["line 5", "line 6", "line 7", "line 8"],
		);

		text.setText("changed");
		tui.requestRender();
		await terminal.waitForRender();
		assert.ok(renders > initialRenders);
		assert.strictEqual(terminal.getViewport()[0]?.trimEnd(), "changed");
		tui.stop();
	});

	it("scrolls faster while Alt is held during wheel input", async () => {
		const terminal = new VirtualTerminal(20, 4);
		const tui = new TuiAltScreen(terminal);
		const text = new Text(Array.from({ length: 12 }, (_, index) => `line ${index + 1}`).join("\n"), 0, 0);
		tui.addChild(text);
		tui.start();
		await terminal.waitForRender();
		assert.strictEqual(tui.viewportTop, 8);

		// Alt modifier sets bit 8 on the wheel button (72 = 64 + 8).
		terminal.sendInput("\x1b[<72;1;1M");
		await terminal.waitForRender();
		assert.strictEqual(tui.viewportTop, 3);
		tui.stop();
	});

	it("does not vertically redispatch misses through horizontal layout containers", async () => {
		const terminal = new VirtualTerminal(20, 2);
		const tui = new TuiAltScreen(terminal);
		let selections = 0;
		const list = new SelectList(
			[
				{ value: "a", label: "A" },
				{ value: "b", label: "B" },
			],
			2,
			{
				selectedPrefix: (text) => text,
				selectedText: (text) => text,
				description: (text) => text,
				scrollInfo: (text) => text,
				noMatch: (text) => text,
			},
		);
		list.onSelect = () => {
			selections += 1;
		};
		tui.setLayoutRoot(
			new HStack([
				{ component: list, basis: 10 },
				{ component: new Text("plain", 0, 0), basis: 10 },
			]),
		);
		tui.start();
		await terminal.waitForRender();

		terminal.sendInput("\x1b[<0;15;1M");
		terminal.sendInput("\x1b[<0;15;1m");
		await terminal.waitForRender();
		assert.strictEqual(selections, 0);
		tui.stop();
	});

	it("uses button-motion tracking inside terminal multiplexers", () => {
		const environmentKeys = ["TMUX", "ZELLIJ", "STY", "TERM"] as const;
		const previousEnvironment = new Map(environmentKeys.map((key) => [key, process.env[key]]));
		try {
			for (const key of environmentKeys) delete process.env[key];
			process.env.TERM = "xterm-256color";
			const directTerminal = new RecordingTerminal();
			const directTui = new TuiAltScreen(directTerminal);
			directTui.start();
			const directWrites = directTerminal.events
				.filter((event): event is { type: "write"; data: string } => event.type === "write")
				.map((event) => event.data)
				.join("");
			assert.ok(directWrites.includes("\x1b[?1003h"));
			directTui.stop();

			const multiplexers = [
				{ name: "tmux environment", environment: { TMUX: "/tmp/tmux/default,1,0" } },
				{ name: "tmux TERM", environment: { TERM: "tmux-256color" } },
				{ name: "Zellij environment", environment: { ZELLIJ: "0" } },
				{ name: "Screen environment", environment: { STY: "123.session" } },
				{ name: "Screen TERM", environment: { TERM: "screen-256color" } },
			];
			for (const { name, environment } of multiplexers) {
				for (const key of environmentKeys) delete process.env[key];
				for (const [key, value] of Object.entries(environment)) process.env[key] = value;
				const terminal = new RecordingTerminal();
				const tui = new TuiAltScreen(terminal);
				tui.start();
				const writes = terminal.events
					.filter((event): event is { type: "write"; data: string } => event.type === "write")
					.map((event) => event.data)
					.join("");
				assert.ok(writes.includes("\x1b[?1002h"), `${name} should enable button-motion tracking`);
				assert.ok(!writes.includes("\x1b[?1003h"), `${name} should not enable all-motion tracking`);
				assert.ok(writes.includes("\x1b[?1006h"), `${name} should enable SGR mouse encoding`);
				tui.stop();
			}
		} finally {
			for (const key of environmentKeys) {
				const value = previousEnvironment.get(key);
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
		}
	});

	it("invokes the right-click paste handler only on Windows outside terminals that paste on right-click", () => {
		const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform");
		const termProgram = process.env.TERM_PROGRAM;
		assert.ok(platformDescriptor);
		const terminal = new VirtualTerminal();
		let pasteCount = 0;
		const tui = new TuiAltScreen(terminal, undefined, undefined, {
			onRightClickPaste: () => {
				pasteCount += 1;
			},
		});
		try {
			Object.defineProperty(process, "platform", { configurable: true, value: "win32" });
			delete process.env.TERM_PROGRAM;
			tui.start();
			terminal.sendInput("\x1b[<2;1;1M");
			terminal.sendInput("\x1b[<2;1;1m");
			assert.strictEqual(pasteCount, 1);

			process.env.TERM_PROGRAM = "vscode";
			terminal.sendInput("\x1b[<2;1;1M");
			assert.strictEqual(pasteCount, 1);

			process.env.TERM_PROGRAM = "Tabby";
			terminal.sendInput("\x1b[<2;1;1M");
			assert.strictEqual(pasteCount, 1);

			Object.defineProperty(process, "platform", { configurable: true, value: "linux" });
			delete process.env.TERM_PROGRAM;
			terminal.sendInput("\x1b[<2;1;1M");
			assert.strictEqual(pasteCount, 1);
		} finally {
			tui.stop();
			Object.defineProperty(process, "platform", platformDescriptor);
			if (termProgram === undefined) delete process.env.TERM_PROGRAM;
			else process.env.TERM_PROGRAM = termProgram;
		}
	});

	it("reveals an auto scrollbar when the pointer enters its hidden track", async () => {
		const terminal = new RecordingTerminal(10, 5);
		const tui = new TuiAltScreen(terminal);
		const scrollView = new ScrollView(
			new Text(Array.from({ length: 20 }, (_, index) => `line ${index + 1}`).join("\n"), 0, 0),
			{ primary: true, scrollbar: "auto", scrollbarHideDelayMs: 20 },
		);
		tui.setLayoutRoot(scrollView);
		tui.start();
		await terminal.waitForRender();
		assert.strictEqual(scrollView.isScrollbarVisible, false);

		terminal.sendInput("\x1b[<35;10;3M");
		await terminal.waitForRender();
		assert.strictEqual(scrollView.isScrollbarVisible, true);
		assert.strictEqual(scrollView.isScrollbarActive, true);
		assert.ok(terminal.getViewport().some((line) => /[│█]/.test(line)));

		terminal.sendInput("\x1b[<35;9;3M");
		await new Promise((resolve) => setTimeout(resolve, 40));
		await terminal.waitForRender();
		assert.strictEqual(scrollView.isScrollbarVisible, false);
		tui.stop();
	});

	it("jumps to a scrollbar track position and continues dragging from there", async () => {
		const terminal = new RecordingTerminal(10, 10);
		const tui = new TuiAltScreen(terminal);
		const scrollView = new ScrollView(
			new Text(Array.from({ length: 50 }, (_, index) => `line ${index + 1}`).join("\n"), 0, 0),
			{ primary: true, scrollbar: "always" },
		);
		tui.setLayoutRoot(scrollView);
		tui.start();
		await terminal.waitForRender();
		assert.strictEqual(scrollView.scrollTop, 0);

		terminal.sendInput("\x1b[<0;10;6M");
		await terminal.waitForRender();
		assert.strictEqual(scrollView.scrollTop, 20);

		terminal.sendInput("\x1b[<32;10;10M");
		await terminal.waitForRender();
		assert.strictEqual(scrollView.scrollTop, 40);

		terminal.sendInput("\x1b[<0;10;10m");
		await terminal.waitForRender();
		assert.ok(terminal.events.every((event) => event.type !== "write" || !event.data.includes("\x1b]52;c;")));
		tui.stop();
	});

	// #9758: wheel line counts can change at runtime; Alt keeps its multiplier.
	it("applies runtime wheel line count updates", async () => {
		const terminal = new VirtualTerminal(20, 4);
		const tui = new TuiAltScreen(terminal, undefined, undefined, { wheelScrollLines: 3 });
		const deltas: Array<number | undefined> = [];
		tui.addChild(
			new MouseRegion(new Text("wheel target", 0, 0), (event) => {
				if (event.type !== "wheel") return undefined;
				deltas.push(event.wheelDelta);
				return { handled: true };
			}),
		);
		tui.start();
		try {
			await terminal.waitForRender();
			terminal.sendInput("\x1b[<64;1;1M");
			tui.setWheelScrollLines(2);
			terminal.sendInput("\x1b[<65;1;1M");
			terminal.sendInput("\x1b[<72;1;1M");
			assert.deepStrictEqual(deltas, [-3, 2, -10]);
		} finally {
			tui.stop();
		}
	});

	it("chains unused wheel delta to an outer scroll view", async () => {
		const terminal = new VirtualTerminal(20, 4);
		const tui = new TuiAltScreen(terminal, undefined, undefined, { wheelScrollLines: 3 });
		const inner = new ScrollView(new Text("i1\ni2\ni3\ni4\ni5\ni6", 0, 0));
		const outer = new ScrollView(
			new VStack([{ component: inner, basis: 2 }, new Text("tail1\ntail2\ntail3\ntail4\ntail5", 0, 0)]),
			{ primary: true },
		);
		tui.setLayoutRoot(outer);
		tui.start();
		await terminal.waitForRender();

		terminal.sendInput("\x1b[<65;1;1M");
		await terminal.waitForRender();
		assert.strictEqual(inner.scrollTop, 3);
		assert.strictEqual(outer.scrollTop, 0);

		terminal.sendInput("\x1b[<65;1;1M");
		await terminal.waitForRender();
		assert.strictEqual(inner.scrollTop, 4);
		assert.strictEqual(outer.scrollTop, 2);
		tui.stop();
	});

	it("supports configurable keyboard viewport navigation with four rows of page overlap", async () => {
		const terminal = new VirtualTerminal(20, 8);
		const tui = new TuiAltScreen(terminal);
		tui.addChild(new Text(Array.from({ length: 12 }, (_, index) => `line ${index + 1}`).join("\n"), 0, 0));
		tui.start();
		await terminal.waitForRender();

		terminal.sendInput("\x1b[57421u");
		terminal.sendInput("\x1b[57421;1:3u");
		await terminal.waitForRender();
		assert.deepStrictEqual(
			terminal.getViewport().map((line) => line.trimEnd()),
			["line 1", "line 2", "line 3", "line 4", "line 5", "line 6", "line 7", "line 8"],
		);

		terminal.sendInput("\x1b[57422u");
		terminal.sendInput("\x1b[57422;1:3u");
		await terminal.waitForRender();
		assert.deepStrictEqual(
			terminal.getViewport().map((line) => line.trimEnd()),
			["line 5", "line 6", "line 7", "line 8", "line 9", "line 10", "line 11", "line 12"],
		);

		terminal.sendInput("\x1b[7^");
		await terminal.waitForRender();
		assert.deepStrictEqual(
			terminal.getViewport().map((line) => line.trimEnd()),
			["line 1", "line 2", "line 3", "line 4", "line 5", "line 6", "line 7", "line 8"],
		);

		terminal.sendInput("\x1b[8^");
		await terminal.waitForRender();
		assert.deepStrictEqual(
			terminal.getViewport().map((line) => line.trimEnd()),
			["line 5", "line 6", "line 7", "line 8", "line 9", "line 10", "line 11", "line 12"],
		);

		tui.stop();
	});

	it("searches normalized rendered transcript text across rows", () => {
		assert.deepStrictEqual(findAltScreenSearchMatches(["alpha QUICK", "brown fox"], "quick brown"), [
			{
				segments: [
					{ row: 0, startCol: 6, endCol: 11 },
					{ row: 1, startCol: 0, endCol: 5 },
				],
			},
		]);
	});

	it("maps normalized ASCII and Unicode search matches back to rendered columns", () => {
		assert.deepStrictEqual(findAltScreenSearchMatches(["\x1b[31mfoo  bar\x1b[0m", "A界🙂éZ"], "oo   bar\nA界🙂é"), [
			{
				segments: [
					{ row: 0, startCol: 1, endCol: 3 },
					{ row: 0, startCol: 5, endCol: 8 },
					{ row: 1, startCol: 0, endCol: 6 },
				],
			},
		]);
	});

	it("exports the rendered-search index from the package root", () => {
		const index = new RootAltScreenSearchIndex();
		const result = index.search(["root export needle"], "needle");
		assert.equal(result.matches.length, 1);
	});

	it("reuses indexed transcript matches until the query or rendered lines change", () => {
		const index = new AltScreenSearchIndex();
		const initial = index.search(["alpha needle", "omega"], "needle");
		assert.strictEqual(initial.changed, true);
		assert.strictEqual(initial.matches.length, 1);

		const cached = index.search(["alpha needle", "omega"], "needle");
		assert.strictEqual(cached.changed, false);
		assert.strictEqual(cached.matches, initial.matches);

		const changedQuery = index.search(["alpha needle", "omega"], "omega");
		assert.strictEqual(changedQuery.changed, true);
		assert.notStrictEqual(changedQuery.matches, initial.matches);
		assert.deepStrictEqual(changedQuery.matches[0]?.segments, [{ row: 1, startCol: 0, endCol: 5 }]);

		const changedLines = index.search(["alpha needle", "no match"], "omega");
		assert.strictEqual(changedLines.changed, true);
		assert.deepStrictEqual(changedLines.matches, []);
	});

	it("renders transcript search with a muted placeholder and right-aligned controls", () => {
		const component = new AltScreenSearchComponent(() => {});
		const rendered = component.render(48);
		const lines = rendered.map((line) => stripTerminalSequences(line));

		assert.strictEqual(lines.length, 3);
		assert.ok(lines.every((line) => visibleWidth(line) === 48));
		assert.match(lines[0] ?? "", /^┌─+┐$/);
		assert.match(lines[1] ?? "", /^│ Find in transcript +│$/);
		assert.ok(rendered[1]?.includes("\x1b[2m"));
		assert.match(lines[2] ?? "", /^└─+ ↑ Shift\+Enter · ↓ Enter ─┘$/);
		const controls = lines[2] ?? "";
		assert.strictEqual(component.getNavigationDirectionAt(2, controls.indexOf("↑")), -1);
		assert.strictEqual(component.getNavigationDirectionAt(2, controls.indexOf("Shift+Enter") + 5), -1);
		assert.strictEqual(component.getNavigationDirectionAt(2, controls.indexOf("·")), undefined);
		assert.strictEqual(component.getNavigationDirectionAt(2, controls.indexOf("↓")), 1);
		assert.strictEqual(component.getNavigationDirectionAt(2, controls.lastIndexOf("Enter") + 2), 1);

		component.handleInput("n");
		component.setResult(0, 2);
		const populatedRender = component.render(48);
		const populated = populatedRender.map((line) => stripTerminalSequences(line));
		assert.ok(populated[1]?.includes("n"));
		assert.ok(populated[1]?.includes("1/2"));
		assert.ok(populatedRender[1]?.includes("\x1b[2m 1/2 \x1b[22m"));
		assert.ok(!populated.some((line) => line.includes("Find in transcript")));
	});

	it("navigates transcript search with hoverable arrow buttons and toggles it with its shortcut", async () => {
		const terminal = new RecordingTerminal(120, 6);
		const tui = new TuiAltScreen(terminal, undefined, undefined, {
			searchNavigationButtonStyle: (text, hovered) => `${hovered ? "\x1b[45m" : "\x1b[44m"}${text}\x1b[49m`,
		});
		tui.addChild(new Text("needle one\nmiddle\nneedle two\nend", 0, 0));
		tui.start();
		await terminal.waitForRender();

		terminal.sendInput("\x1b[102;6u");
		terminal.sendInput("needle");
		await terminal.waitForRender();
		let viewport = terminal.getViewport();
		assert.ok(viewport.some((line) => line.includes("1/2")));
		assert.ok(viewport.some((line) => line.includes("↑ Shift+Enter · ↓ Enter")));

		let arrowRow = viewport.findIndex((line) => line.includes("↑") && line.includes("↓"));
		let arrowColumn = viewport[arrowRow]?.lastIndexOf("Enter") ?? -1;
		assert.ok(arrowRow >= 0 && arrowColumn >= 0);
		const hoverEventCount = terminal.events.length;
		terminal.sendInput(`\x1b[<35;${arrowColumn + 1};${arrowRow + 1}M`);
		await terminal.waitForRender();
		assert.ok(
			terminal.events
				.slice(hoverEventCount)
				.some((event) => event.type === "write" && event.data.includes("\x1b[45m↓ Enter\x1b[49m")),
		);
		terminal.sendInput(`\x1b[<0;${arrowColumn + 1};${arrowRow + 1}M`);
		await terminal.waitForRender();
		viewport = terminal.getViewport();
		assert.ok(viewport.some((line) => line.includes("2/2")));
		assert.ok(viewport.some((line) => line.includes("↑ Shift+Enter · ↓ Enter")));

		arrowRow = viewport.findIndex((line) => line.includes("↑") && line.includes("↓"));
		arrowColumn = (viewport[arrowRow]?.indexOf("Shift+Enter") ?? -3) + 3;
		assert.ok(arrowRow >= 0 && arrowColumn >= 0);
		terminal.sendInput(`\x1b[<0;${arrowColumn + 1};${arrowRow + 1}M`);
		await terminal.waitForRender();
		assert.ok(terminal.getViewport().some((line) => line.includes("1/2")));
		assert.ok(terminal.getViewport().some((line) => line.includes("↑ Shift+Enter · ↓ Enter")));

		terminal.sendInput("\x1b[102;6u");
		await terminal.waitForRender();
		assert.ok(!terminal.getViewport().some((line) => line.includes("↑ Shift+Enter · ↓ Enter")));
		tui.stop();
	});

	it("does not treat transcript box drawing as search navigation buttons", async () => {
		const terminal = new VirtualTerminal(80, 10);
		const tui = new TuiAltScreen(terminal);
		tui.addChild(
			new Text(
				[
					"needle one",
					"middle",
					"needle two",
					"filler",
					"┌────────────────────────────────────────┐",
					"│ box                                    │",
					"└────────────────────────────────────────┘",
					"end",
				].join("\n"),
				0,
				0,
			),
		);
		tui.start();
		await terminal.waitForRender();

		terminal.sendInput("\x1b[102;6u");
		terminal.sendInput("needle");
		await terminal.waitForRender();
		let viewport = terminal.getViewport();
		assert.ok(viewport.some((line) => line.includes("1/2")));
		assert.ok(!viewport.some((line) => line.includes("2/2")));

		const boxBottomRow = viewport.findIndex((line) => line.startsWith("└"));
		assert.ok(boxBottomRow >= 0);
		terminal.sendInput(`\x1b[<0;24;${boxBottomRow + 1}M`);
		await terminal.waitForRender();

		viewport = terminal.getViewport();
		assert.ok(viewport.some((line) => line.includes("1/2")));
		assert.ok(!viewport.some((line) => line.includes("2/2")));
		tui.stop();
	});

	it("uses configured styles for current and non-current search matches", async () => {
		const terminal = new RecordingTerminal(60, 4);
		const tui = new TuiAltScreen(terminal, undefined, undefined, {
			searchMatchStyle: (text) => `\x1b[41m${text}\x1b[49m`,
			searchCurrentMatchStyle: (text) => `\x1b[42m${text}\x1b[49m`,
		});
		tui.addChild(new Text("needle first\nmiddle\nneedle second\nend", 0, 0));
		tui.start();
		await terminal.waitForRender();

		terminal.sendInput("\x1b[102;6u");
		terminal.sendInput("needle");
		await terminal.waitForRender();

		assert.ok(
			terminal.events.some((event) => event.type === "write" && event.data.includes("\x1b[42mneedle\x1b[49m")),
		);
		assert.ok(
			terminal.events.some((event) => event.type === "write" && event.data.includes("\x1b[41mneedle\x1b[49m")),
		);
		tui.stop();
	});

	// #9549: scroll frames reuse earlier output; search must still see content that changed in between.
	it("keeps search matches current across view-only scroll frames and content changes", async () => {
		const terminal = new RecordingTerminal(60, 8);
		const tui = new TuiAltScreen(terminal);
		const lines = Array.from({ length: 12 }, (_, index) => (index === 4 ? "line 5 needle one" : `line ${index + 1}`));
		const transcriptText = new Text(lines.join("\n"), 0, 0);
		const transcript = new ScrollView(transcriptText, { follow: "end", primary: true });
		tui.setLayoutRoot(transcript);
		tui.start();
		await terminal.waitForRender();

		terminal.sendInput("\x1b[102;6u");
		terminal.sendInput("needle");
		await terminal.waitForRender();
		assert.ok(terminal.getViewport().some((line) => line.includes("1/1")));

		for (let index = 0; index < 3; index++) terminal.sendInput("\x1b[<65;1;4M");
		await terminal.waitForRender();
		const scrolledTop = transcript.scrollTop;
		assert.ok(scrolledTop > 0);

		lines[10] = "line 11 needle two";
		transcriptText.setText(lines.join("\n"));
		tui.requestRender();
		await terminal.waitForRender();
		assert.ok(terminal.getViewport().some((line) => line.includes("1/2")));

		terminal.sendInput("\x1b[103;6u");
		await terminal.waitForRender();
		assert.ok(terminal.getViewport().some((line) => line.includes("2/2")));
		assert.ok(terminal.getViewport().some((line) => line.includes("line 11 needle two")));
		tui.stop();
	});

	it("searches the transcript with Ctrl+Shift+F and restores editor focus on close", async () => {
		const terminal = new RecordingTerminal(60, 8);
		const tui = new TuiAltScreen(terminal);
		const transcriptText = new Text(
			Array.from({ length: 12 }, (_, index) => {
				if (index === 4) return "line 5 needle one";
				if (index === 9) return "line 10 needle two";
				return `line ${index + 1}`;
			}).join("\n"),
			0,
			0,
		);
		const transcript = new ScrollView(transcriptText, { follow: "end", primary: true });
		const editorInputs: string[] = [];
		const editor = {
			focused: false,
			render: () => ["editor"],
			invalidate: () => {},
			handleInput: (data: string) => editorInputs.push(data),
		};
		tui.setLayoutRoot(
			new VStack([
				{ component: transcript, basis: 0, grow: 1, minSize: 1 },
				{ component: editor, basis: 1, shrink: 0 },
			]),
		);
		tui.setFocus(editor);
		tui.start();
		await terminal.waitForRender();

		terminal.sendInput("\x1b[102;6u");
		terminal.sendInput("needle");
		await terminal.waitForRender();
		assert.strictEqual(transcript.isFollowingEnd, false);
		assert.ok(terminal.getViewport().some((line) => line.includes("2/2")));
		assert.ok(terminal.getViewport().some((line) => line.includes("↑ Shift+Enter · ↓ Enter")));
		assert.ok(terminal.getViewport().some((line) => line.includes("line 10 needle two")));
		assert.deepStrictEqual(editorInputs, []);
		assert.ok(
			terminal.events.some((event) => event.type === "write" && event.data.includes("\x1b[1;7mneedle\x1b[22;27m")),
		);

		for (let index = 0; index < 6; index++) terminal.sendInput("\x1b[<64;1;4M");
		await terminal.waitForRender();
		assert.strictEqual(transcript.scrollTop, 0);
		assert.ok(terminal.getViewport().some((line) => line.includes("needle") && line.includes("2/2")));

		terminal.sendInput("\x07");
		await terminal.waitForRender();
		assert.ok(terminal.getViewport().some((line) => line.includes("1/2")));
		assert.ok(terminal.getViewport().some((line) => line.includes("line 5 needle one")));

		terminal.sendInput("\x1b[103;6u");
		await terminal.waitForRender();
		assert.ok(terminal.getViewport().some((line) => line.includes("2/2")));
		assert.ok(terminal.getViewport().some((line) => line.includes("line 10 needle two")));

		terminal.sendInput("\x1b");
		terminal.sendInput("x");
		await terminal.waitForRender();
		assert.ok(!terminal.getViewport().some((line) => line.includes("↑ Shift+Enter · ↓ Enter")));
		assert.deepStrictEqual(editorInputs, ["x"]);

		tui.stop();
	});

	it("scrolls the transcript by half a page with custom bindings", async () => {
		const originalKeybindings = getKeybindings();
		const terminal = new VirtualTerminal(20, 10);
		const tui = new TuiAltScreen(terminal);
		setKeybindings(
			new KeybindingsManager(TUI_KEYBINDINGS, {
				"tui.altScreen.halfPageUp": "ctrl+u",
				"tui.altScreen.halfPageDown": "ctrl+d",
			}),
		);
		try {
			tui.addChild(new Text(Array.from({ length: 30 }, (_, index) => `line ${index + 1}`).join("\n"), 0, 0));
			tui.start();
			await terminal.waitForRender();
			assert.strictEqual(tui.viewportTop, 20);

			terminal.sendInput("\x15");
			await terminal.waitForRender();
			assert.strictEqual(tui.viewportTop, 15);

			terminal.sendInput("\x04");
			await terminal.waitForRender();
			assert.strictEqual(tui.viewportTop, 20);
		} finally {
			tui.stop();
			setKeybindings(originalKeybindings);
		}
	});

	it("scrolls the transcript by one line with custom bindings", async () => {
		const originalKeybindings = getKeybindings();
		const terminal = new VirtualTerminal(20, 10);
		const tui = new TuiAltScreen(terminal);
		setKeybindings(
			new KeybindingsManager(TUI_KEYBINDINGS, {
				"tui.altScreen.lineUp": "ctrl+y",
				"tui.altScreen.lineDown": "ctrl+e",
			}),
		);
		try {
			tui.addChild(new Text(Array.from({ length: 30 }, (_, index) => `line ${index + 1}`).join("\n"), 0, 0));
			tui.start();
			await terminal.waitForRender();
			assert.strictEqual(tui.viewportTop, 20);

			terminal.sendInput("\x19");
			await terminal.waitForRender();
			assert.strictEqual(tui.viewportTop, 19);

			terminal.sendInput("\x05");
			await terminal.waitForRender();
			assert.strictEqual(tui.viewportTop, 20);
		} finally {
			tui.stop();
			setKeybindings(originalKeybindings);
		}
	});

	it("routes Home and End to the focused component and Ctrl+Home/End to the transcript", async () => {
		const terminal = new VirtualTerminal(20, 6);
		const tui = new TuiAltScreen(terminal);
		const transcript = new ScrollView(
			new Text(Array.from({ length: 12 }, (_, index) => `line ${index + 1}`).join("\n"), 0, 0),
			{ follow: "end", primary: true },
		);
		const editorInputs: string[] = [];
		const editor = {
			focused: false,
			render: () => ["editor"],
			invalidate: () => {},
			handleInput: (data: string) => editorInputs.push(data),
		};
		tui.setLayoutRoot(
			new VStack([
				{ component: transcript, basis: 0, grow: 1, minSize: 1 },
				{ component: editor, basis: 1, shrink: 0 },
			]),
		);
		tui.setFocus(editor);
		tui.start();
		await terminal.waitForRender();

		const bottom = transcript.scrollTop;
		assert.ok(bottom > 0);

		// #10314: unmodified Home/End belong to the editor in every UI mode.
		const editorKeys = ["\x1bOH", "\x1b[F", "\x1b[57423u", "\x1b[5;5~", "\x1b[6;5~"];
		for (const input of editorKeys) terminal.sendInput(input);
		await terminal.waitForRender();
		assert.strictEqual(transcript.scrollTop, bottom);
		assert.deepStrictEqual(editorInputs, editorKeys);

		terminal.sendInput("\x1b[1;5H");
		await terminal.waitForRender();
		assert.strictEqual(transcript.scrollTop, 0);

		terminal.sendInput("\x1b[1;5F");
		await terminal.waitForRender();
		assert.strictEqual(transcript.scrollTop, bottom);
		assert.strictEqual(transcript.isFollowingEnd, true);

		terminal.sendInput("\x1b[57423;5u");
		terminal.sendInput("\x1b[57423;5:3u");
		await terminal.waitForRender();
		assert.strictEqual(transcript.scrollTop, 0);

		terminal.sendInput("\x1b[6~");
		await terminal.waitForRender();
		assert.strictEqual(transcript.scrollTop, 1);
		assert.deepStrictEqual(editorInputs, editorKeys);

		tui.stop();
	});

	it("jumps between OSC 133 semantic prompt markers", async () => {
		const terminal = new VirtualTerminal(20, 3);
		const tui = new TuiAltScreen(terminal);
		tui.addChild(
			new Text(
				[1, 2, 3, 4].flatMap((message) => [`${OSC133_ZONE_START}message ${message}`, "detail"]).join("\n"),
				0,
				0,
			),
		);
		tui.start();
		await terminal.waitForRender();
		assert.strictEqual(tui.viewportTop, 5);

		terminal.sendInput("\x1b[57419;6u");
		terminal.sendInput("\x1b[57419;6:3u");
		await terminal.waitForRender();
		assert.strictEqual(tui.viewportTop, 4);
		assert.strictEqual(terminal.getViewport()[0]?.trimEnd(), "message 3");

		terminal.sendInput("\x1b[1;6A");
		await terminal.waitForRender();
		assert.strictEqual(tui.viewportTop, 2);
		assert.strictEqual(terminal.getViewport()[0]?.trimEnd(), "message 2");

		terminal.sendInput("\x1b[57420;6u");
		terminal.sendInput("\x1b[57420;6:3u");
		await terminal.waitForRender();
		assert.strictEqual(tui.viewportTop, 4);
		assert.strictEqual(terminal.getViewport()[0]?.trimEnd(), "message 3");

		terminal.sendInput("\x1b[1;6B");
		await terminal.waitForRender();
		assert.strictEqual(tui.viewportTop, 5);
		assert.strictEqual(terminal.getViewport()[1]?.trimEnd(), "message 4");
		assert.strictEqual(tui.isFollowingOutput, true);

		tui.stop();
	});

	it("emits iTerm2 OSC 1337 pixels and no Kitty commands (X080)", async () => {
		setCapabilities({ images: "iterm2", trueColor: true, hyperlinks: true });
		try {
			const terminal = new RecordingTerminal(20, 3);
			const tui = new TuiAltScreen(terminal);
			tui.addChild({
				render: () => ["content"],
				invalidate: () => {},
			});
			tui.addChild(
				new Image(
					"AAAA",
					"image/png",
					{ fallbackColor: (value) => value },
					{ filename: "example.png" },
					{ widthPx: 10, heightPx: 10 },
				),
			);
			tui.start();
			await terminal.waitForRender();
			tui.stop();
			const wire = terminal.events
				.filter((event) => event.type === "write")
				.map((event) => (event.type === "write" ? event.data : ""))
				.join("");
			assert.ok(!wire.includes("\x1b_G"), "no Kitty APC in the iTerm2 path");
			assert.ok(!wire.includes("\x1b]133;"), "no OSC 133 zone markers in the iTerm2 path");
			assert.ok(wire.includes("\x1b]1337;File="), "iTerm2 paints real OSC 1337 pixels");
			assert.ok(!wire.includes("[Image:"), "no text fallback when the capability admits pixels");
		} finally {
			resetCapabilitiesCache();
		}
	});

	it("clears stale iTerm2 image placements when they leave the viewport", async () => {
		setCapabilities({ images: "iterm2", trueColor: true, hyperlinks: true });
		try {
			const terminal = new RecordingTerminal(20, 3);
			const tui = new TuiAltScreen(terminal);
			const imageLine = "\x1b]1337;File=inline=1;width=2;height=auto:AAAA\x07";
			tui.addChild({
				render: () => [imageLine, "", "", "after", "more", "end"],
				invalidate: () => {},
			});
			tui.start();
			await terminal.waitForRender();
			tui.scrollToTop();
			await terminal.waitForRender();
			const eventCount = terminal.events.length;

			tui.scrollBy(1);
			await terminal.waitForRender();
			assert.ok(
				terminal.events.slice(eventCount).some((event) => event.type === "write" && event.data.includes("\x1b[2J")),
			);
			tui.stop();
		} finally {
			resetCapabilitiesCache();
		}
	});

	it("crops a Kitty image whose first line is above the viewport", async () => {
		const terminal = new RecordingTerminal(20, 3);
		const tui = new TuiAltScreen(terminal);
		const imageId = 123;
		const imageLine = encodeKitty("AAAA", { columns: 2, rows: 3, imageId, moveCursor: false });
		registerKittyImageMetadata({ imageId, columns: 2, rows: 3, widthPx: 100, heightPx: 100 });
		tui.addChild({
			render: () => ["before", imageLine, "", "", "after", "end"],
			invalidate: () => {},
		});
		tui.start();
		await terminal.waitForRender();

		assert.strictEqual(tui.viewportTop, 3);
		assert.ok(
			terminal.events.some(
				(event) => event.type === "write" && event.data.includes("i=123") && event.data.includes("y=66,h=34,r=1"),
			),
		);

		tui.stop();
	});

	it("crops a Kitty image in a padded, colored box whose first line is above the viewport", async () => {
		const terminal = new RecordingTerminal(20, 3);
		const tui = new TuiAltScreen(terminal);
		const imageId = 11271;
		const imageLine = encodeKitty("AAAA", { columns: 2, rows: 3, imageId, moveCursor: false });
		registerKittyImageMetadata({ imageId, columns: 2, rows: 3, widthPx: 100, heightPx: 100 });
		const box = new Box(1, 0, (text: string) => `\x1b[44m${text}\x1b[49m`);
		box.addChild({ render: () => [imageLine, "", ""], invalidate: () => {} });
		tui.addChild({ render: () => ["before"], invalidate: () => {} });
		tui.addChild(box);
		tui.addChild({ render: () => ["after", "end"], invalidate: () => {} });
		tui.start();
		await terminal.waitForRender();

		assert.strictEqual(tui.viewportTop, 3);
		assert.ok(
			terminal.events.some(
				(event) => event.type === "write" && event.data.includes("i=11271") && event.data.includes("y=66,h=34,r=1"),
			),
		);

		tui.stop();
	});

	it("crops a Kitty image whose placeholder rows contain text when its first line is above the viewport", async () => {
		// Regression test for #11271: borders or side-by-side text on placeholder rows stopped the search.
		const terminal = new RecordingTerminal(20, 3);
		const tui = new TuiAltScreen(terminal);
		const imageId = 11272;
		const imageLine = encodeKitty("AAAA", { columns: 2, rows: 3, imageId, moveCursor: false });
		registerKittyImageMetadata({ imageId, columns: 2, rows: 3, widthPx: 100, heightPx: 100 });
		tui.addChild({ render: () => ["before", imageLine, "   | side", "   | side"], invalidate: () => {} });
		tui.addChild({ render: () => ["after", "end"], invalidate: () => {} });
		tui.start();
		await terminal.waitForRender();

		assert.strictEqual(tui.viewportTop, 3);
		assert.ok(
			terminal.events.some(
				(event) => event.type === "write" && event.data.includes("i=11272") && event.data.includes("y=66,h=34,r=1"),
			),
		);

		tui.stop();
	});

	it("redraws Kitty images after writes to covered rows", async () => {
		// Regression test for #10319: in WezTerm, a scrollbar update below an unchanged image anchor erased its cells.
		let tui: TuiAltScreen | undefined;
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		try {
			const terminal = new RecordingTerminal(20, 4);
			const imageId = 10319;
			const imageLine = encodeKitty("AAAA", { columns: 2, rows: 3, imageId, moveCursor: false });
			registerKittyImageMetadata({ imageId, columns: 2, rows: 3, widthPx: 100, heightPx: 100 });
			let coveredLine = "";
			tui = new TuiAltScreen(terminal);
			tui.setLayoutRoot({
				render: () => [imageLine, coveredLine, "", "after"],
				invalidate: () => {},
			});
			tui.start();
			await terminal.waitForRender();
			const eventCount = terminal.events.length;

			coveredLine = "changed";
			tui.requestRender();
			await terminal.waitForRender();
			const redrawWrites = terminal.events
				.slice(eventCount)
				.filter((event): event is { type: "write"; data: string } => event.type === "write")
				.map((event) => event.data)
				.join("");
			const placementIndex = redrawWrites.indexOf("\x1b_Ga=p,q=2");
			assert.ok(redrawWrites.includes("\x1b_Ga=d,d=a,q=2\x1b\\"));
			assert.ok(placementIndex > redrawWrites.indexOf("changed"));
			assert.ok(!redrawWrites.includes("\x1b_Ga=T"));
		} finally {
			tui?.stop();
			resetCapabilitiesCache();
		}
	});

	it("keeps uploaded Kitty images across a full redraw", async () => {
		// Regression test for #12010: Kitty frees image data without placements on ED 2, so a full redraw
		// that deleted placements and then cleared the screen left placement-only reuse pointing at nothing.
		let tui: TuiAltScreen | undefined;
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		try {
			const terminal = new RecordingTerminal(20, 6);
			const imageId = 12010;
			const imageLine = encodeKitty("AAAA", { columns: 2, rows: 3, imageId, moveCursor: false });
			registerKittyImageMetadata({ imageId, columns: 2, rows: 3, widthPx: 100, heightPx: 100 });
			tui = new TuiAltScreen(terminal);
			tui.setLayoutRoot({ render: () => ["before", imageLine, "", "", "after"], invalidate: () => {} });
			tui.start();
			await terminal.waitForRender();
			const eventCount = terminal.events.length;

			terminal.resize(20, 8);
			await terminal.waitForRender();
			const redrawWrites = terminal.events
				.slice(eventCount)
				.filter((event): event is { type: "write"; data: string } => event.type === "write")
				.map((event) => event.data)
				.join("");
			assert.ok(redrawWrites.includes("\x1b_Ga=p,q=2"));
			assert.ok(!redrawWrites.includes("\x1b_Ga=T"));
			assert.ok(!redrawWrites.includes("\x1b[2J"));
			assert.ok(terminal.getViewport().some((line) => line.trimEnd() === "after"));
		} finally {
			tui?.stop();
			resetCapabilitiesCache();
		}
	});

	it("draws Kitty images after clearing the rows they cover", async () => {
		// Regression test for #11835: Orca's xterm.js image addon stores images in cells, so clearing
		// the covered rows after the placement erased all but the first image row.
		let tui: TuiAltScreen | undefined;
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		try {
			const terminal = new RecordingTerminal(20, 5);
			const imageId = 11835;
			const imageLine = encodeKitty("AAAA", { columns: 2, rows: 3, imageId, moveCursor: false });
			registerKittyImageMetadata({ imageId, columns: 2, rows: 3, widthPx: 100, heightPx: 100 });
			tui = new TuiAltScreen(terminal);
			tui.setLayoutRoot({ render: () => ["before", imageLine, "", "", "after"], invalidate: () => {} });
			tui.start();
			await terminal.waitForRender();

			const writes = terminal.events
				.filter((event): event is { type: "write"; data: string } => event.type === "write")
				.map((event) => event.data)
				.join("");
			const transmitIndex = writes.indexOf("\x1b_Ga=T");
			assert.ok(transmitIndex > writes.lastIndexOf("\x1b[4;1H\x1b[2K"));
			assert.ok(transmitIndex > writes.indexOf("after"));
		} finally {
			tui?.stop();
			resetCapabilitiesCache();
		}
	});

	it("reuses moved Kitty images without dropping HStack siblings", async () => {
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		try {
			const terminal = new RecordingTerminal(20, 6);
			const tui = new TuiAltScreen(terminal);
			const label = new Text("left", 0, 0);
			const image = new Image(
				"A".repeat(8192),
				"image/png",
				{ fallbackColor: (value) => value },
				{},
				{ widthPx: 100, heightPx: 100 },
			);
			const header = new Text("header", 0, 0);
			const row = new HStack([
				{ component: label, basis: 10 },
				{ component: image, basis: 10 },
			]);
			tui.setLayoutRoot(
				new VStack([
					{ component: header, basis: "auto" },
					{ component: row, basis: 4 },
				]),
			);
			tui.start();
			await terminal.waitForRender();
			assert.ok(terminal.events.some((event) => event.type === "write" && event.data.includes("\x1b_Ga=T")));

			const eventCount = terminal.events.length;
			label.setText("changed");
			header.setText("header\nsecond");
			tui.requestRender();
			await terminal.waitForRender();
			const redrawWrites = terminal.events
				.slice(eventCount)
				.filter((event): event is { type: "write"; data: string } => event.type === "write")
				.map((event) => event.data)
				.join("");
			const placementIndex = redrawWrites.indexOf("\x1b_Ga=p,q=2");
			assert.ok(redrawWrites.includes("\x1b_Ga=d,d=a,q=2\x1b\\"));
			assert.ok(placementIndex > redrawWrites.indexOf("changed"));
			assert.ok(!redrawWrites.includes("\x1b_Ga=T"));
			assert.ok(redrawWrites.length < 2000, `expected placement-only redraw, got ${redrawWrites.length} bytes`);
			assert.ok(terminal.getViewport().some((line) => line.trimEnd() === "changed"));
			tui.stop();
		} finally {
			resetCapabilitiesCache();
		}
	});

	it("yields a displayed native Kitty placement to an overlay and re-places it afterwards", async () => {
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		try {
			const terminal = new RecordingTerminal(20, 6);
			const tui = new TuiAltScreen(terminal);
			const imageId = 4242;
			const imageLine = encodeKitty("AAAA", { columns: 2, rows: 3, imageId, moveCursor: false });
			registerKittyImageMetadata({ imageId, columns: 2, rows: 3, widthPx: 100, heightPx: 100 });
			tui.addChild({ render: () => ["header", imageLine, "", "", "tail"], invalidate: () => {} });
			const wire = (): string =>
				terminal.events
					.filter((event): event is { type: "write"; data: string } => event.type === "write")
					.map((event) => event.data)
					.join("");
			tui.start();
			await terminal.waitForRender();
			assert.ok(wire().includes(`i=${imageId}`), "the placement paints while nothing covers it");

			// The overlay lands on the block's third row: a body row, not the anchor.
			terminal.events.length = 0;
			const overlay = { render: () => ["MODAL"], invalidate: () => {} };
			const handle = tui.showOverlay(overlay, { row: 3, col: 0, width: 10 });
			tui.renderNow();
			await terminal.waitForRender();
			const covered = wire();
			assert.ok(covered.includes("\x1b_Ga=d,d=a,q=2\x1b\\"), "the old placement is removed for the frame");
			assert.ok(!covered.includes("a=p,"), "the covered placement is not placed this frame");
			assert.ok(covered.includes("MODAL"), "the overlay itself is painted");
			assert.ok(!covered.includes("a=d,d=I"), "no image data is freed");

			handle.hide();
			terminal.events.length = 0;
			tui.renderNow();
			await terminal.waitForRender();
			const restored = wire();
			assert.ok(restored.includes("a=p,"), "the placement returns after close");
			assert.ok(restored.includes(`i=${imageId}`), "the same image id is re-placed");
			assert.ok(!restored.includes("a=d,d=I"), "closing frees no image data");
			assert.ok(
				terminal.getViewport().every((line) => !line.includes("MODAL")),
				"the overlay text is gone from the screen",
			);
			tui.stop();
		} finally {
			resetCapabilitiesCache();
		}
	});

	it("yields a Direct iTerm2 image block to an overlay inside AltScreen and restores it (X080)", async () => {
		setCapabilities({ images: "iterm2", trueColor: true, hyperlinks: false });
		try {
			const terminal = new RecordingTerminal(20, 6);
			const tui = new TuiAltScreen(terminal);
			const anchorLine = "\x1b[2A\x1b]1337;File=inline=1;size=4;width=2;height=auto:AAAA\x07";
			tui.addChild({ render: () => ["header", "", "", anchorLine, "tail"], invalidate: () => {} });
			const wire = (): string =>
				terminal.events
					.filter((event): event is { type: "write"; data: string } => event.type === "write")
					.map((event) => event.data)
					.join("");
			tui.start();
			await terminal.waitForRender();
			assert.ok(wire().includes("]1337;File="), "the image paints while nothing covers it");

			// The overlay lands on the block's TOP row, not the anchor row.
			terminal.events.length = 0;
			const handle = tui.showOverlay({ render: () => ["MODAL"], invalidate: () => {} }, { row: 1, col: 0, width: 10 });
			tui.renderNow();
			await terminal.waitForRender();
			const covered = wire();
			assert.ok(!covered.includes("]1337;File="), "the covered block is not re-emitted in this frame");
			assert.ok(covered.includes("MODAL"), "the overlay itself is painted");
			assert.ok(terminal.getViewport().some((line) => line.includes("MODAL")), "the overlay text is readable");

			handle.hide();
			terminal.events.length = 0;
			tui.renderNow();
			await terminal.waitForRender();
			assert.ok(wire().includes("]1337;File="), "the same image returns after close");
			tui.stop();
		} finally {
			resetCapabilitiesCache();
		}
	});

	it("retains recently offscreen Kitty images for placement-only reuse", async () => {
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		try {
			const terminal = new RecordingTerminal(20, 1);
			const tui = new TuiAltScreen(terminal);
			const imageId = 321;
			const imageLine = encodeKitty("AAAA", { columns: 2, rows: 1, imageId, moveCursor: false });
			registerKittyImageMetadata({ imageId, columns: 2, rows: 1, widthPx: 100, heightPx: 50 });
			tui.setLayoutRoot(
				new ScrollView(
					{
						render: () => [imageLine, "after"],
						invalidate: () => {},
					},
					{ primary: true },
				),
			);
			tui.start();
			await terminal.waitForRender();
			assert.ok(terminal.events.some((event) => event.type === "write" && event.data.includes("\x1b_Ga=T")));

			const eventCount = terminal.events.length;
			tui.scrollBy(1);
			await terminal.waitForRender();
			tui.scrollBy(-1);
			await terminal.waitForRender();
			const reentryWrites = terminal.events
				.slice(eventCount)
				.filter((event): event is { type: "write"; data: string } => event.type === "write")
				.map((event) => event.data)
				.join("");
			assert.ok(reentryWrites.includes("\x1b_Ga=p,q=2"));
			assert.ok(!reentryWrites.includes("\x1b_Ga=T"));
			assert.ok(!reentryWrites.includes(`\x1b_Ga=d,d=I,i=${imageId},q=2\x1b\\`));
			tui.stop();
		} finally {
			resetCapabilitiesCache();
		}
	});

	it("evicts the least recently visible Kitty image when the cache is full", async () => {
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		try {
			const terminal = new RecordingTerminal(20, 1);
			const tui = new TuiAltScreen(terminal);
			const firstImageId = 500;
			const imageLines = Array.from({ length: 18 }, (_, index) => {
				const imageId = firstImageId + index;
				registerKittyImageMetadata({ imageId, columns: 2, rows: 1, widthPx: 100, heightPx: 50 });
				return encodeKitty("AAAA", { columns: 2, rows: 1, imageId, moveCursor: false });
			});
			tui.setLayoutRoot(
				new ScrollView(
					{
						render: () => imageLines,
						invalidate: () => {},
					},
					{ primary: true },
				),
			);
			tui.start();
			await terminal.waitForRender();
			for (let index = 1; index < imageLines.length; index++) {
				tui.scrollBy(1);
				await terminal.waitForRender();
			}
			assert.ok(
				terminal.events.some(
					(event) => event.type === "write" && event.data.includes(`\x1b_Ga=d,d=I,i=${firstImageId},q=2\x1b\\`),
				),
			);

			const eventCount = terminal.events.length;
			tui.scrollToTop();
			await terminal.waitForRender();
			const reentryWrites = terminal.events
				.slice(eventCount)
				.filter((event): event is { type: "write"; data: string } => event.type === "write")
				.map((event) => event.data)
				.join("");
			assert.ok(reentryWrites.includes("\x1b_Ga=T"));
			tui.stop();
		} finally {
			resetCapabilitiesCache();
		}
	});

	it("evicts offscreen Kitty images when decoded raster memory exceeds the cache quota", async () => {
		setCapabilities({ images: "kitty", trueColor: true, hyperlinks: true });
		try {
			const terminal = new RecordingTerminal(20, 1);
			const tui = new TuiAltScreen(terminal);
			const firstImageId = 600;
			const imageLines = Array.from({ length: 4 }, (_, index) => {
				const imageId = firstImageId + index;
				registerKittyImageMetadata({ imageId, columns: 2, rows: 1, widthPx: 3840, heightPx: 2160 });
				return encodeKitty("AAAA", { columns: 2, rows: 1, imageId, moveCursor: false });
			});
			tui.setLayoutRoot(
				new ScrollView(
					{
						render: () => imageLines,
						invalidate: () => {},
					},
					{ primary: true },
				),
			);
			tui.start();
			await terminal.waitForRender();
			for (let index = 1; index < imageLines.length; index++) {
				tui.scrollBy(1);
				await terminal.waitForRender();
			}
			assert.ok(
				terminal.events.some(
					(event) => event.type === "write" && event.data.includes(`\x1b_Ga=d,d=I,i=${firstImageId},q=2\x1b\\`),
				),
			);
			tui.stop();
		} finally {
			resetCapabilitiesCache();
		}
	});

	it("opens an OSC 8 hyperlink with specific or generic release codes, but not on drag", async () => {
		const terminal = new RecordingTerminal(20, 3);
		const openedUrls: string[] = [];
		const tui = new TuiAltScreen(terminal, undefined, undefined, {
			openUrl: (url) => openedUrls.push(url),
		});
		const url = "https://example.com/path?q=1";
		const belUrl = "https://example.com/bel";
		const emojiUrl = "https://example.com/emoji";
		tui.addChild(
			new Text(
				`${hyperlink("link", url)}\n\x1b]8;;${belUrl}\x07link\x1b]8;;\x07\n${hyperlink("🙂", emojiUrl)}`,
				0,
				0,
			),
		);
		tui.start();
		await terminal.waitForRender();

		terminal.sendInput("\x1b[<0;2;1M");
		terminal.sendInput("\x1b[<3;2;1m");
		await terminal.waitForRender();
		assert.deepStrictEqual(openedUrls, [url]);

		terminal.sendInput("\x1b[<0;2;2M");
		terminal.sendInput("\x1b[<0;2;2m");
		await terminal.waitForRender();
		assert.deepStrictEqual(openedUrls, [url, belUrl]);

		terminal.sendInput("\x1b[<0;2;3M");
		terminal.sendInput("\x1b[<0;2;3m");
		await terminal.waitForRender();
		assert.deepStrictEqual(openedUrls, [url, belUrl, emojiUrl]);

		terminal.sendInput("\x1b[<0;2;1M");
		terminal.sendInput("\x1b[<32;4;1M");
		terminal.sendInput("\x1b[<0;4;1m");
		await terminal.waitForRender();
		assert.deepStrictEqual(openedUrls, [url, belUrl, emojiUrl]);

		tui.stop();
	});

	it("selects visible text with the mouse and copies it with OSC 52 after a generic release", async () => {
		const terminal = new RecordingTerminal(20, 4);
		const tui = new TuiAltScreen(terminal);
		tui.addChild(new Text("\x1b[1mal\x1b[0mpha\nbeta\ngamma\ndelta", 0, 0));
		tui.start();
		await terminal.waitForRender();

		terminal.sendInput("\x1b[<0;1;1M");
		terminal.sendInput("\x1b[<32;4;2M");
		terminal.sendInput("\x1b[<3;4;2m");
		await terminal.waitForRender();

		const expectedClipboardSequence = `\x1b]52;c;${Buffer.from("alpha\nbeta").toString("base64")}\x07`;
		const clipboardWrites = terminal.events.filter(
			(event) => event.type === "write" && event.data.includes("\x1b]52;c;"),
		);
		assert.ok(
			clipboardWrites.some((event) => event.type === "write" && event.data.includes(expectedClipboardSequence)),
			JSON.stringify(clipboardWrites),
		);
		assert.ok(terminal.events.some((event) => event.type === "write" && event.data.includes("\x1b[7m")));
		assert.ok(
			terminal.events.some((event) => event.type === "write" && event.data.includes("al\x1b[0m\x1b[7mpha")),
			"selection inverse must be reapplied after a reset inside the selection",
		);
		assert.ok(terminal.getViewport().some((line) => line.includes("Copied!")));

		tui.stop();
	});

	it("uses an injected copySelection handler instead of OSC 52 and reports success", async () => {
		const terminal = new RecordingTerminal(20, 4);
		const copied: string[] = [];
		const tui = new TuiAltScreen(terminal, undefined, undefined, {
			copySelection: async (text) => {
				copied.push(text);
				return true;
			},
		});
		tui.addChild(new Text("alpha\nbeta\ngamma\ndelta", 0, 0));
		tui.start();
		await terminal.waitForRender();

		terminal.sendInput("\x1b[<0;1;1M");
		terminal.sendInput("\x1b[<32;4;2M");
		terminal.sendInput("\x1b[<0;4;2m");
		await terminal.waitForRender();

		assert.deepStrictEqual(copied, ["alpha\nbeta"]);
		assert.ok(
			terminal.events.every((event) => event.type !== "write" || !event.data.includes("\x1b]52;c;")),
			"must not emit OSC 52 when a copySelection handler is provided",
		);
		assert.ok(terminal.getViewport().some((line) => line.includes("Copied!")));

		tui.stop();
	});

	it("flashes a specific error returned by the injected copySelection handler", async () => {
		// Regression test for #9618.
		const terminal = new RecordingTerminal(80, 4);
		const tui = new TuiAltScreen(terminal, undefined, undefined, {
			copyOnSelect: false,
			copySelection: async () => "Clipboard unavailable: install wl-clipboard",
		});
		let flashDuration: number | undefined;
		const flash = tui.flash.bind(tui);
		tui.flash = (message, durationMs) => {
			flashDuration = durationMs;
			flash(message, durationMs);
		};
		tui.addChild(new Text("alpha\nbeta\ngamma\ndelta", 0, 0));
		tui.start();
		await terminal.waitForRender();

		terminal.sendInput("\x1b[<0;1;1M");
		terminal.sendInput("\x1b[<32;4;2M");
		terminal.sendInput("\x1b[<0;4;2m");
		await terminal.waitForRender();
		assert.strictEqual(await tui.copyActiveSelectionToClipboard(), false);
		await terminal.waitForRender();

		assert.ok(terminal.getViewport().some((line) => line.includes("Clipboard unavailable: install wl-clipboard")));
		assert.ok(terminal.getViewport().every((line) => !line.includes("Copy failed")));
		assert.strictEqual(flashDuration, 5000);
		tui.stop();
	});

	it("leaves selections visible without copying when copyOnSelect is disabled", async () => {
		const terminal = new RecordingTerminal(20, 4);
		const copied: string[] = [];
		const tui = new TuiAltScreen(terminal, undefined, undefined, {
			copyOnSelect: false,
			copySelection: async (text) => {
				copied.push(text);
				return true;
			},
		});
		tui.addChild(new Text("alpha\nbeta\ngamma\ndelta", 0, 0));
		tui.start();
		await terminal.waitForRender();

		terminal.sendInput("\x1b[<0;1;1M");
		terminal.sendInput("\x1b[<32;4;2M");
		terminal.sendInput("\x1b[<0;4;2m");
		await terminal.waitForRender();

		assert.deepStrictEqual(copied, []);
		assert.strictEqual(tui.hasActiveSelection(), true);
		assert.ok(terminal.events.some((event) => event.type === "write" && event.data.includes("\x1b[7m")));
		assert.ok(terminal.getViewport().every((line) => !line.includes("Copied!")));

		tui.stop();
	});

	it("copies an active selection programmatically", async () => {
		const terminal = new RecordingTerminal(20, 4);
		const copied: string[] = [];
		const tui = new TuiAltScreen(terminal, undefined, undefined, {
			copySelection: async (text) => {
				copied.push(text);
				return true;
			},
		});
		tui.addChild(new Text("alpha\nbeta\ngamma\ndelta", 0, 0));
		tui.start();
		await terminal.waitForRender();

		assert.strictEqual(tui.hasActiveSelection(), false);
		assert.strictEqual(await tui.copyActiveSelectionToClipboard(), false);

		terminal.sendInput("\x1b[<0;1;1M");
		terminal.sendInput("\x1b[<32;4;2M");
		terminal.sendInput("\x1b[<0;4;2m");
		await terminal.waitForRender();

		assert.deepStrictEqual(copied, ["alpha\nbeta"]);
		assert.strictEqual(tui.hasActiveSelection(), true);

		copied.length = 0;
		assert.strictEqual(await tui.copyActiveSelectionToClipboard(), true);
		await terminal.waitForRender();

		assert.deepStrictEqual(copied, ["alpha\nbeta"]);
		assert.ok(terminal.getViewport().some((line) => line.includes("Copied!")));

		tui.stop();
	});

	it("flashes an error when the injected copySelection handler fails", async () => {
		const terminal = new RecordingTerminal(20, 4);
		const tui = new TuiAltScreen(terminal, undefined, undefined, {
			copySelection: async () => false,
		});
		tui.addChild(new Text("alpha\nbeta\ngamma\ndelta", 0, 0));
		tui.start();
		await terminal.waitForRender();

		terminal.sendInput("\x1b[<0;1;1M");
		terminal.sendInput("\x1b[<32;4;2M");
		terminal.sendInput("\x1b[<0;4;2m");
		await terminal.waitForRender();

		assert.ok(terminal.getViewport().some((line) => line.includes("Copy failed")));
		assert.ok(
			terminal.events.every((event) => event.type !== "write" || !event.data.includes("\x1b]52;c;")),
			"must not emit OSC 52 when a copySelection handler is provided",
		);

		tui.stop();
	});

	it("does not append whitespace to double-click word highlighting", async () => {
		const terminal = new RecordingTerminal(20, 1);
		const tui = new TuiAltScreen(terminal);
		tui.addChild(new Text("foo  bar", 0, 0));
		tui.start();
		await terminal.waitForRender();

		terminal.sendInput("\x1b[<0;1;1M");
		terminal.sendInput("\x1b[<0;1;1m");
		terminal.sendInput("\x1b[<0;3;1M");
		await terminal.waitForRender();

		assert.ok(terminal.events.some((event) => event.type === "write" && event.data.includes("foo\x1b[27m")));
		tui.stop();
	});

	it("coalesces slash and hyphen separated segments for double-click word selection", async () => {
		for (const { line, needle } of [
			{ line: "extensions/starline/fixed-editor/compositor.ts", needle: "starline" },
			{ line: "earendil-works/pi-tui", needle: "works" },
			{ line: "~/.pi/agent/settings.json", needle: "agent" },
			{ line: "~\\Documents\\pi", needle: "Documents" },
			{ line: "foo+bar", needle: "bar" },
		]) {
			const copied: string[] = [];
			const terminal = new RecordingTerminal(80, 1);
			const tui = new TuiAltScreen(terminal, undefined, undefined, {
				copySelection: async (text) => {
					copied.push(text);
					return true;
				},
			});
			tui.addChild(new Text(line, 0, 0));
			tui.start();
			await terminal.waitForRender();

			const oneBasedClickColumn = line.indexOf(needle) + 1;
			terminal.sendInput(`\x1b[<0;${oneBasedClickColumn};1M`);
			terminal.sendInput(`\x1b[<0;${oneBasedClickColumn};1m`);
			terminal.sendInput(`\x1b[<0;${oneBasedClickColumn};1M`);
			terminal.sendInput(`\x1b[<0;${oneBasedClickColumn};1m`);
			await terminal.waitForRender();

			assert.deepStrictEqual(copied, [line]);
			tui.stop();
		}
	});

	it("highlights a complete whitespace segment during a word drag", async () => {
		const terminal = new RecordingTerminal(20, 1);
		const tui = new TuiAltScreen(terminal);
		tui.addChild(new Text("foo  bar", 0, 0));
		tui.start();
		await terminal.waitForRender();

		terminal.sendInput("\x1b[<0;1;1M");
		terminal.sendInput("\x1b[<0;1;1m");
		terminal.sendInput("\x1b[<0;2;1M");
		terminal.sendInput("\x1b[<32;4;1M");
		await terminal.waitForRender();

		assert.ok(terminal.events.some((event) => event.type === "write" && event.data.includes("foo  \x1b[27m")));
		tui.stop();
	});

	it("selects whole words on double click, extends word drags, and selects lines on triple click", async () => {
		const terminal = new RecordingTerminal(20, 2);
		const tui = new TuiAltScreen(terminal);
		tui.addChild(new Text("zero alpha beta\ngamma delta", 0, 0));
		tui.start();
		await terminal.waitForRender();

		// The second click lands on a different character in alpha.
		terminal.sendInput("\x1b[<0;6;1M");
		terminal.sendInput("\x1b[<0;6;1m");
		terminal.sendInput("\x1b[<0;10;1M");
		terminal.sendInput("\x1b[<0;10;1m");
		await terminal.waitForRender();
		const alpha = `\x1b]52;c;${Buffer.from("alpha").toString("base64")}\x07`;
		assert.ok(terminal.events.some((event) => event.type === "write" && event.data.includes(alpha)));

		// A double-click drag includes each word touched, rather than partial words.
		terminal.sendInput("\x1b[<0;12;1M");
		terminal.sendInput("\x1b[<0;12;1m");
		terminal.sendInput("\x1b[<0;14;1M");
		terminal.sendInput("\x1b[<32;3;2M");
		terminal.sendInput("\x1b[<0;3;2m");
		await terminal.waitForRender();
		const words = `\x1b]52;c;${Buffer.from("beta\ngamma").toString("base64")}\x07`;
		assert.ok(terminal.events.some((event) => event.type === "write" && event.data.includes(words)));

		terminal.sendInput("\x1b[<0;7;2M");
		terminal.sendInput("\x1b[<0;7;2m");
		terminal.sendInput("\x1b[<0;9;2M");
		terminal.sendInput("\x1b[<0;9;2m");
		terminal.sendInput("\x1b[<0;11;2M");
		terminal.sendInput("\x1b[<0;11;2m");
		await terminal.waitForRender();
		const line = `\x1b]52;c;${Buffer.from("gamma delta").toString("base64")}\x07`;
		assert.ok(terminal.events.some((event) => event.type === "write" && event.data.includes(line)));

		tui.stop();
	});

	it("does not repaint idle or zero-width selections on focus loss", async () => {
		const terminal = new RecordingTerminal(20, 4);
		const tui = new TuiAltScreen(terminal);
		tui.addChild(new Text("alpha\nbeta\ngamma\ndelta", 0, 0));
		tui.start();
		await terminal.waitForRender();

		const writeCount = () => terminal.events.filter((event) => event.type === "write").length;
		const clipboardWriteCount = () =>
			terminal.events.filter((event) => event.type === "write" && event.data.includes("\x1b]52;c;")).length;

		const idleWriteCount = writeCount();
		terminal.sendInput("\x1b[O");
		terminal.sendInput("\x1b[I");
		await terminal.waitForRender();
		assert.strictEqual(writeCount(), idleWriteCount);

		// A completed click leaves a zero-width anchor, but later orphaned drag/release events must not extend it.
		terminal.sendInput("\x1b[<0;1;1M");
		terminal.sendInput("\x1b[<0;1;1m");
		terminal.sendInput("\x1b[<32;4;2M");
		terminal.sendInput("\x1b[<0;4;2m");
		await terminal.waitForRender();
		assert.strictEqual(clipboardWriteCount(), 0);

		// Losing focus after a press without a drag cancels the press without repainting.
		terminal.sendInput("\x1b[<0;1;3M");
		await terminal.waitForRender();
		const pressedWriteCount = writeCount();
		terminal.sendInput("\x1b[O");
		terminal.sendInput("\x1b[I");
		await terminal.waitForRender();
		assert.strictEqual(writeCount(), pressedWriteCount);
		terminal.sendInput("\x1b[<32;4;2M");
		terminal.sendInput("\x1b[<0;4;2m");
		await terminal.waitForRender();
		assert.strictEqual(clipboardWriteCount(), 0);
		assert.ok(terminal.events.some((event) => event.type === "write" && event.data.includes("\x1b[?1004h")));

		tui.stop();
		assert.ok(terminal.events.some((event) => event.type === "write" && event.data.includes("\x1b[?1004l")));
	});

	it("clears an active visible selection on focus loss and ignores orphan events", async () => {
		const terminal = new RecordingTerminal(20, 4);
		const tui = new TuiAltScreen(terminal);
		tui.addChild(new Text("alpha\nbeta\ngamma\ndelta", 0, 0));
		tui.start();
		await terminal.waitForRender();

		terminal.sendInput("\x1b[<0;1;1M");
		terminal.sendInput("\x1b[<32;4;2M");
		await terminal.waitForRender();
		const focusLossEventCount = terminal.events.length;
		terminal.sendInput("\x1b[O");
		terminal.sendInput("\x1b[I");
		await terminal.waitForRender();
		const focusLossWrites = terminal.events
			.slice(focusLossEventCount)
			.filter((event): event is { type: "write"; data: string } => event.type === "write")
			.map((event) => event.data)
			.join("");
		assert.ok(focusLossWrites.includes("alpha"));
		assert.ok(focusLossWrites.includes("beta"));
		assert.ok(!focusLossWrites.includes("\x1b[7m"));

		terminal.sendInput("\x1b[<32;4;2M");
		terminal.sendInput("\x1b[<0;4;2m");
		await terminal.waitForRender();
		assert.ok(terminal.events.every((event) => event.type !== "write" || !event.data.includes("\x1b]52;c;")));
		tui.stop();
	});

	it("releases the selection press-time component snapshot when the selection ends (X018 lifecycle)", async () => {
		const terminal = new RecordingTerminal(20, 4);
		const tui = new TuiAltScreen(terminal);
		tui.addChild(new Text("alpha\nbeta\ngamma\ndelta", 0, 0));
		tui.start();
		await terminal.waitForRender();
		const snapshotOf = (): Set<unknown> | undefined =>
			(tui as unknown as { selectionPressDispatchComponents: Set<unknown> | undefined }).selectionPressDispatchComponents;

		// Press on empty space (row 4, below the text): the selection press
		// snapshots the reached set.
		terminal.sendInput("\x1b[<0;1;4M");
		await terminal.waitForRender();
		assert.ok(snapshotOf() !== undefined, "the selection press must snapshot the reached set");

		// Drag + release: the gesture ends and the snapshot must be
		// released (no dead component references retained).
		terminal.sendInput("\x1b[<32;4;4M");
		terminal.sendInput("\x1b[<3;4;4m");
		await terminal.waitForRender();
		assert.equal(snapshotOf(), undefined, "the press-time snapshot must be released when the selection ends");
		tui.stop();
	});

	it("retains a completed visible selection across focus changes", async () => {
		const terminal = new RecordingTerminal(20, 4);
		const tui = new TuiAltScreen(terminal);
		tui.addChild(new Text("alpha\nbeta\ngamma\ndelta", 0, 0));
		tui.start();
		await terminal.waitForRender();

		terminal.sendInput("\x1b[<0;1;1M");
		terminal.sendInput("\x1b[<32;4;2M");
		terminal.sendInput("\x1b[<0;4;2m");
		await terminal.waitForRender();
		const completedWriteCount = terminal.events.filter((event) => event.type === "write").length;
		terminal.sendInput("\x1b[O");
		terminal.sendInput("\x1b[I");
		await terminal.waitForRender();
		assert.strictEqual(terminal.events.filter((event) => event.type === "write").length, completedWriteCount);

		const redrawEventCount = terminal.events.length;
		tui.renderNow(true);
		const redrawWrites = terminal.events
			.slice(redrawEventCount)
			.filter((event): event is { type: "write"; data: string } => event.type === "write")
			.map((event) => event.data)
			.join("");
		assert.ok(redrawWrites.includes("alpha"));
		assert.ok(redrawWrites.includes("beta"));
		assert.ok(redrawWrites.includes("\x1b[7m"));
		tui.stop();
	});

	it("stacks flash messages and collapses them as they expire", async () => {
		const terminal = new VirtualTerminal(20, 4);
		const tui = new TuiAltScreen(terminal);
		tui.addChild(new Text("one\ntwo\nthree\nfour", 0, 0));
		tui.start();
		await terminal.waitForRender();

		tui.flash("First", 80);
		tui.flash("Second", 500);
		await terminal.waitForRender();
		let viewport = terminal.getViewport();
		assert.ok(viewport[0]?.endsWith(" First "));
		assert.ok(viewport[1]?.endsWith(" Second "));

		await new Promise((resolve) => setTimeout(resolve, 100));
		await terminal.waitForRender();
		viewport = terminal.getViewport();
		assert.ok(viewport[0]?.endsWith(" Second "));
		assert.ok(!viewport.some((line) => line.includes("First")));

		tui.stop();
	});

	it("auto-scrolls and extends a drag selection held at the viewport edge", async () => {
		const terminal = new RecordingTerminal(20, 4);
		const tui = new TuiAltScreen(terminal);
		tui.addChild(new Text(Array.from({ length: 10 }, (_, index) => `line ${index + 1}`).join("\n"), 0, 0));
		tui.start();
		await terminal.waitForRender();
		assert.strictEqual(tui.viewportTop, 6);

		terminal.sendInput("\x1b[<0;1;3M");
		terminal.sendInput("\x1b[<32;1;1M");
		await new Promise((resolve) => setTimeout(resolve, 130));
		await terminal.waitForRender();

		const selectionTop = tui.viewportTop;
		assert.ok(selectionTop < 6, `expected auto-scroll above row 6, got ${selectionTop}`);
		terminal.sendInput("\x1b[<0;1;1m");
		await terminal.waitForRender();

		const selectedLines = Array.from({ length: 8 - selectionTop }, (_, index) => `line ${selectionTop + index + 1}`);
		selectedLines.push("l");
		const expectedClipboardSequence = `\x1b]52;c;${Buffer.from(selectedLines.join("\n")).toString("base64")}\x07`;
		assert.ok(
			terminal.events.some((event) => event.type === "write" && event.data.includes(expectedClipboardSequence)),
			JSON.stringify(terminal.events.filter((event) => event.type === "write" && event.data.includes("\x1b]52;c;"))),
		);
		tui.stop();
	});

	it("snaps mouse selection to CJK, emoji, and combining grapheme boundaries", async () => {
		const terminal = new RecordingTerminal(20, 2);
		const tui = new TuiAltScreen(terminal);
		tui.addChild(new Text("A界🙂éZ", 0, 0));
		tui.start();
		await terminal.waitForRender();

		const wideSelection = `\x1b]52;c;${Buffer.from("界🙂").toString("base64")}\x07`;
		terminal.sendInput("\x1b[<0;3;1M");
		terminal.sendInput("\x1b[<32;4;1M");
		terminal.sendInput("\x1b[<0;4;1m");
		await terminal.waitForRender();
		assert.strictEqual(
			terminal.events.filter((event) => event.type === "write" && event.data.includes(wideSelection)).length,
			1,
		);

		terminal.sendInput("\x1b[<0;5;1M");
		terminal.sendInput("\x1b[<32;2;1M");
		terminal.sendInput("\x1b[<0;2;1m");
		await terminal.waitForRender();
		assert.strictEqual(
			terminal.events.filter((event) => event.type === "write" && event.data.includes(wideSelection)).length,
			2,
		);

		const combiningSelection = `\x1b]52;c;${Buffer.from("éZ").toString("base64")}\x07`;
		terminal.sendInput("\x1b[<0;6;1M");
		terminal.sendInput("\x1b[<32;7;1M");
		terminal.sendInput("\x1b[<0;7;1m");
		await terminal.waitForRender();
		assert.ok(terminal.events.some((event) => event.type === "write" && event.data.includes(combiningSelection)));

		tui.stop();
	});

	it("ignores horizontal trackpad wheel events", async () => {
		const terminal = new VirtualTerminal(20, 4);
		const tui = new TuiAltScreen(terminal);
		tui.addChild(new Text(Array.from({ length: 8 }, (_, index) => `line ${index + 1}`).join("\n"), 0, 0));
		tui.start();
		await terminal.waitForRender();

		terminal.sendInput("\x1b[<66;1;1M");
		terminal.sendInput("\x1b[<67;1;1M");
		await terminal.waitForRender();
		assert.strictEqual(tui.viewportTop, 4);
		assert.deepStrictEqual(
			terminal.getViewport().map((line) => line.trimEnd()),
			["line 5", "line 6", "line 7", "line 8"],
		);

		tui.stop();
	});

	it("dispatches clicks to nested mouse regions without breaking drag selection", async () => {
		const terminal = new RecordingTerminal(20, 2);
		const tui = new TuiAltScreen(terminal);
		let clicks = 0;
		tui.addChild(
			new MouseRegion(new Text("clickable\nselectable", 0, 0), (event) => {
				if (event.type !== "click") return undefined;
				clicks += 1;
				return { handled: true };
			}),
		);
		tui.start();
		await terminal.waitForRender();

		terminal.sendInput("\x1b[<0;2;1M");
		terminal.sendInput("\x1b[<0;2;1m");
		await terminal.waitForRender();
		assert.strictEqual(clicks, 1);

		terminal.sendInput("\x1b[<0;1;1M");
		terminal.sendInput("\x1b[<32;4;2M");
		terminal.sendInput("\x1b[<0;4;2m");
		await terminal.waitForRender();
		assert.strictEqual(clicks, 1);
		assert.ok(terminal.events.some((event) => event.type === "write" && event.data.includes("\x1b]52;c;")));
		tui.stop();
	});

	it("focuses and captures drag gestures for mouse-aware components", async () => {
		const terminal = new VirtualTerminal(20, 2);
		const tui = new TuiAltScreen(terminal);
		const events: string[] = [];
		const component = {
			render: () => ["control"],
			invalidate: () => {},
			handleMouse: (event: TuiMouseEvent) => {
				events.push(event.type);
				return event.type === "press" ? { handled: true, capture: true, focus: true } : { handled: true };
			},
		};
		tui.addChild(component);
		tui.start();
		try {
			await terminal.waitForRender();

			terminal.sendInput("\x1b[<0;1;1M");
			terminal.sendInput("\x1b[<32;5;2M");
			terminal.sendInput("\x1b[<0;5;2m");
			await terminal.waitForRender();

			assert.deepStrictEqual(events, ["press", "drag", "release"]);
			// Boolean identity assertion: a strictEqual failure would print
			// the WHOLE TUI object in the diff and hang the test runner.
			assert.ok(tui.getFocusedComponent() === component, "mouse focus must target the clicked component");
		} finally {
			tui.stop();
		}
	});

	it("reports consecutive click counts to component-owned controls", async () => {
		const terminal = new VirtualTerminal(20, 1);
		const tui = new TuiAltScreen(terminal);
		const clickCounts: number[] = [];
		tui.addChild({
			render: () => ["control"],
			invalidate: () => {},
			handleMouse: (event) => {
				if (event.type === "press") return { handled: true };
				if (event.type === "click") {
					clickCounts.push(event.clickCount ?? 0);
					return { handled: true };
				}
				return undefined;
			},
		});
		tui.start();
		await terminal.waitForRender();

		for (let count = 0; count < 3; count++) {
			terminal.sendInput("\x1b[<0;1;1M");
			terminal.sendInput("\x1b[<0;1;1m");
		}
		await terminal.waitForRender();
		assert.deepStrictEqual(clickCounts, [1, 2, 3]);
		tui.stop();
	});

	it("does not rerender for handled no-op pointer motion", async () => {
		const terminal = new RecordingTerminal(20, 2);
		const tui = new TuiAltScreen(terminal);
		let renderCount = 0;
		tui.addChild({
			render: () => {
				renderCount += 1;
				return ["hover target"];
			},
			invalidate: () => {},
			handleMouse: (event) => (event.type === "move" ? { handled: true } : undefined),
		});
		tui.start();
		await terminal.waitForRender();
		const renderedBeforeMotion = renderCount;
		const writesBeforeMotion = terminal.events.filter((event) => event.type === "write").length;

		terminal.sendInput("\x1b[<35;1;1M");
		await terminal.waitForRender();
		assert.strictEqual(renderCount, renderedBeforeMotion);
		assert.strictEqual(terminal.events.filter((event) => event.type === "write").length, writesBeforeMotion);
		tui.stop();
	});

	it("lets mouse-aware components consume wheel events before viewport scrolling", async () => {
		const terminal = new VirtualTerminal(20, 3);
		const tui = new TuiAltScreen(terminal);
		let wheelEvents = 0;
		tui.addChild(
			new MouseRegion(
				new Text(Array.from({ length: 8 }, (_, index) => `line ${index + 1}`).join("\n"), 0, 0),
				(event) => {
					if (event.type !== "wheel") return undefined;
					wheelEvents += 1;
					return { handled: true };
				},
			),
		);
		tui.start();
		await terminal.waitForRender();
		const viewportTop = tui.viewportTop;

		terminal.sendInput("\x1b[<64;1;1M");
		await terminal.waitForRender();
		assert.strictEqual(wheelEvents, 1);
		assert.strictEqual(tui.viewportTop, viewportTop);
		tui.stop();
	});

	it("restores keyboard state before leaving alt mode and prints the full document", async () => {
		const terminal = new RecordingTerminal(20, 3);
		const tui = new TuiAltScreen(terminal);
		tui.addChild(new Text("first\nsecond\nthird\nfourth\nfifth\nsixth", 0, 0));
		tui.start();
		await terminal.waitForRender();
		tui.stop();

		const startIndex = terminal.events.findIndex((event) => event.type === "start");
		const altScreenEnterIndex = terminal.events.findIndex(
			(event) => event.type === "write" && event.data.includes("\x1b[?1049h"),
		);
		const stopIndex = terminal.events.findIndex((event) => event.type === "stop");
		const mouseDisableIndex = terminal.events.findIndex(
			(event) => event.type === "write" && event.data.includes("\x1b[?1006l"),
		);
		const mainScreenRestoreIndex = terminal.events.findIndex(
			(event) => event.type === "write" && event.data.includes("\x1b[?1049l"),
		);
		assert.ok(altScreenEnterIndex >= 0 && altScreenEnterIndex < startIndex);
		assert.ok(mouseDisableIndex >= 0 && mouseDisableIndex < stopIndex);
		assert.ok(mainScreenRestoreIndex > stopIndex);

		const restoreEvent = terminal.events[mainScreenRestoreIndex];
		assert.strictEqual(restoreEvent?.type, "write");
		if (restoreEvent?.type === "write") {
			assert.ok(restoreEvent.data.includes("first"));
			assert.ok(restoreEvent.data.includes("second"));
			assert.ok(restoreEvent.data.includes("third"));
			assert.ok(restoreEvent.data.includes("fourth"));
			assert.ok(restoreEvent.data.includes("fifth"));
			assert.ok(restoreEvent.data.includes("sixth"));
			assert.ok(restoreEvent.data.indexOf("first") < restoreEvent.data.indexOf("sixth"));
		}
	});

	it("gives wheel and viewport keys to a focused overlay", async () => {
		const terminal = new VirtualTerminal(20, 6);
		const tui = new TuiAltScreen(terminal);
		tui.addChild(new Text(Array.from({ length: 12 }, (_, index) => `line ${index + 1}`).join("\n"), 0, 0));
		const overlay = new InputOverlay();
		tui.start();
		await terminal.waitForRender();
		const topBefore = tui.viewportTop;
		const handle = tui.showOverlay(overlay);
		await terminal.waitForRender();
		assert.strictEqual(overlay.focused, true);

		const wheel = "\x1b[<64;10;3M";
		const keys = ["\x1b[5~", "\x1b[6~", "\x1bOH", "\x1bOF", wheel];
		for (const key of keys) terminal.sendInput(key);
		await terminal.waitForRender();

		assert.deepStrictEqual(overlay.inputs, keys);
		assert.strictEqual(tui.viewportTop, topBefore);

		handle.hide();
		await terminal.waitForRender();
		terminal.sendInput("\x1b[5~");
		await terminal.waitForRender();
		assert.ok(tui.viewportTop < topBefore);
		tui.stop();
	});

	it("keeps the viewport interactive for a focused viewportPassthrough overlay (X058)", async () => {
		const terminal = new VirtualTerminal(20, 6);
		const tui = new TuiAltScreen(terminal);
		tui.addChild(new Text(Array.from({ length: 12 }, (_, index) => `line ${index + 1}`).join("\n"), 0, 0));
		const overlay = new InputOverlay();
		tui.start();
		await terminal.waitForRender();
		const topBefore = tui.viewportTop;
		const handle = tui.showOverlay(overlay, { viewportPassthrough: true, width: 6, anchor: "top-left" });
		await terminal.waitForRender();
		assert.strictEqual(overlay.focused, true, "the passthrough overlay still owns the keyboard");

		// Editing keys the focused component can consume stay with the overlay:
		// the narrow allow-list never steals Home/End, Ctrl+U/Ctrl+D or typing.
		const editing = ["a", "\x1bOH", "\x1bOF", "\x15", "\x04"];
		for (const key of editing) terminal.sendInput(key);
		await terminal.waitForRender();
		assert.deepStrictEqual(overlay.inputs, editing);
		assert.strictEqual(tui.viewportTop, topBefore, "editing keys never scroll the viewport");

		// PageUp/PageDown page the viewport and are consumed BEFORE the overlay.
		terminal.sendInput("\x1b[5~");
		await terminal.waitForRender();
		assert.ok(tui.viewportTop < topBefore, "PageUp pages the viewport");
		assert.ok(!overlay.inputs.includes("\x1b[5~"), "PageUp was consumed by the viewport");
		const paged = tui.viewportTop;
		terminal.sendInput("\x1b[6~");
		await terminal.waitForRender();
		assert.ok(tui.viewportTop > paged, "PageDown pages back down");
		assert.ok(!overlay.inputs.includes("\x1b[6~"), "PageDown was consumed by the viewport");

		// The wheel scrolls the primary viewport on BOTH sides of the overlay
		// rectangle when the overlay's component does not handle it.
		const topBeforeWheel = tui.viewportTop;
		terminal.sendInput("\x1b[<64;3;1M"); // inside the overlay rectangle (row 0)
		terminal.sendInput("\x1b[<64;10;4M"); // outside the overlay rectangle
		await terminal.waitForRender();
		assert.ok(tui.viewportTop < topBeforeWheel, "wheel scrolls on both sides of the overlay");
		assert.ok(!overlay.inputs.includes("\x1b[<64;3;1M"), "the wheel never reaches the overlay component");

		// An ordinary modal above stops the passthrough immediately; hiding it
		// restores the overlay's passthrough.
		const modal = new InputOverlay();
		const modalHandle = tui.showOverlay(modal);
		await terminal.waitForRender();
		const topWithModal = tui.viewportTop;
		terminal.sendInput("\x1b[5~");
		terminal.sendInput("\x1b[<64;1;1M");
		await terminal.waitForRender();
		assert.strictEqual(tui.viewportTop, topWithModal, "an ordinary modal above blocks the viewport");
		assert.deepStrictEqual(modal.inputs, ["\x1b[5~", "\x1b[<64;1;1M"]);
		modalHandle.hide();
		await terminal.waitForRender();
		terminal.sendInput("\x1b[5~");
		await terminal.waitForRender();
		assert.ok(tui.viewportTop < topWithModal, "hiding the modal restores the passthrough");
		handle.hide();
		tui.stop();
	});

	it("keeps the scrollbar and background selection live for a focused viewportPassthrough overlay (X058)", async () => {
		const terminal = new VirtualTerminal(10, 6);
		const tui = new TuiAltScreen(terminal);
		const scrollView = new ScrollView(
			new Text(Array.from({ length: 40 }, (_, index) => `line ${index + 1}`).join("\n"), 0, 0),
			{ primary: true, scrollbar: "always" },
		);
		tui.setLayoutRoot(scrollView);
		tui.start();
		await terminal.waitForRender();

		const handle = tui.showOverlay(new InputOverlay(), { viewportPassthrough: true, width: 6, anchor: "top-left" });
		await terminal.waitForRender();
		terminal.sendInput("\x1b[<35;10;3M"); // move onto the scrollbar track column
		await terminal.waitForRender();
		assert.strictEqual(scrollView.isScrollbarActive, true, "the scrollbar stays hoverable");

		terminal.sendInput("\x1b[<0;10;6M"); // press the track
		await terminal.waitForRender();
		assert.ok(scrollView.scrollTop > 0, "dragging the scrollbar still scrolls");
		terminal.sendInput("\x1b[<0;10;6m"); // release the track
		await terminal.waitForRender();

		// Background selection outside the overlay rectangle still works.
		terminal.sendInput("\x1b[<0;1;2M");
		terminal.sendInput("\x1b[<32;5;2M");
		terminal.sendInput("\x1b[<0;5;2m");
		await terminal.waitForRender();
		assert.strictEqual(tui.hasActiveSelection(), true, "background text selection still works");

		// An ordinary modal above blocks the scrollbar again.
		const modalHandle = tui.showOverlay(new InputOverlay());
		await terminal.waitForRender();
		terminal.sendInput("\x1b[<35;10;3M");
		await terminal.waitForRender();
		assert.strictEqual(scrollView.isScrollbarActive, false, "a blocking modal disables the scrollbar");
		modalHandle.hide();
		handle.hide();
		tui.stop();
	});

	it("never lets a nonCapturing overlay opt into viewport passthrough (X058)", async () => {
		const terminal = new VirtualTerminal(10, 6);
		const tui = new TuiAltScreen(terminal);
		const scrollView = new ScrollView(
			new Text(Array.from({ length: 40 }, (_, index) => `line ${index + 1}`).join("\n"), 0, 0),
			{ primary: true, scrollbar: "always" },
		);
		tui.setLayoutRoot(scrollView);
		tui.start();
		await terminal.waitForRender();

		// The option is documented as ignored for a nonCapturing overlay: the
		// scrollbar must stay blocked exactly like any other visible overlay.
		// The narrow top-left box leaves the scrollbar column free so the hover
		// path (not the overlay rectangle) is what is under test.
		tui.showOverlay(new InputOverlay(), { nonCapturing: true, viewportPassthrough: true, width: 4, anchor: "top-left" });
		await terminal.waitForRender();
		terminal.sendInput("\x1b[<35;10;3M"); // move onto the scrollbar track column
		await terminal.waitForRender();
		assert.strictEqual(scrollView.isScrollbarActive, false, "a nonCapturing overlay keeps the scrollbar blocked");
		tui.stop();
	});

	it("keeps viewport scrolling when an overlay is not focused", async () => {
		const terminal = new VirtualTerminal(20, 6);
		const tui = new TuiAltScreen(terminal);
		const editor = new InputOverlay();
		tui.addChild(new Text(Array.from({ length: 12 }, (_, index) => `line ${index + 1}`).join("\n"), 0, 0));
		tui.setFocus(editor);
		tui.start();
		await terminal.waitForRender();
		const topBefore = tui.viewportTop;

		const hidden = tui.showOverlay(new InputOverlay());
		hidden.setHidden(true);
		const nonCapturing = new InputOverlay();
		tui.showOverlay(nonCapturing, { nonCapturing: true });
		const unfocused = new InputOverlay();
		const unfocusedHandle = tui.showOverlay(unfocused);
		unfocusedHandle.unfocus();
		await terminal.waitForRender();
		assert.strictEqual(nonCapturing.focused, false);
		assert.strictEqual(unfocused.focused, false);

		terminal.sendInput("\x1b[5~");
		terminal.sendInput("\x1b[<64;10;3M");
		await terminal.waitForRender();
		assert.ok(tui.viewportTop < topBefore);
		assert.deepStrictEqual(nonCapturing.inputs, []);
		assert.deepStrictEqual(unfocused.inputs, []);
		tui.stop();
	});

	it("keeps viewport scrolling while transcript search is focused", async () => {
		const terminal = new VirtualTerminal(20, 6);
		const tui = new TuiAltScreen(terminal);
		tui.addChild(new Text(Array.from({ length: 12 }, (_, index) => `line ${index + 1}`).join("\n"), 0, 0));
		tui.start();
		await terminal.waitForRender();
		const topBefore = tui.viewportTop;

		terminal.sendInput("\x1b[102;6u");
		await terminal.waitForRender();
		assert.ok(terminal.getViewport().some((line) => line.includes("↑ ↓")));

		terminal.sendInput("\x1b[5~");
		terminal.sendInput("\x1b[<64;1;4M");
		await terminal.waitForRender();
		assert.ok(tui.viewportTop < topBefore);
		assert.ok(terminal.getViewport().some((line) => line.includes("↑ ↓")));
		tui.stop();
	});
});

	it("crops a Kitty image in a padded, colored box whose first line is above the viewport", async () => {
		const terminal = new RecordingTerminal(20, 3);
		const tui = new TuiAltScreen(terminal);
		const imageId = 11271;
		const imageLine = encodeKitty("AAAA", { columns: 2, rows: 3, imageId, moveCursor: false });
		registerKittyImageMetadata({ imageId, columns: 2, rows: 3, widthPx: 100, heightPx: 100 });
		const box = new Box(1, 0, (text: string) => `\x1b[44m${text}\x1b[49m`);
		box.addChild({ render: () => [imageLine, "", ""], invalidate: () => {} });
		tui.addChild({ render: () => ["before"], invalidate: () => {} });
		tui.addChild(box);
		tui.addChild({ render: () => ["after", "end"], invalidate: () => {} });
		tui.start();
		await terminal.waitForRender();

		assert.strictEqual(tui.viewportTop, 3);
		assert.ok(
			terminal.events.some(
				(event) => event.type === "write" && event.data.includes("i=11271") && event.data.includes("y=66,h=34,r=1"),
			),
		);

		tui.stop();
	});

	it("crops a Kitty image whose placeholder rows contain text when its first line is above the viewport", async () => {
		// Regression test for #11271: borders or side-by-side text on placeholder rows stopped the search.
		const terminal = new RecordingTerminal(20, 3);
		const tui = new TuiAltScreen(terminal);
		const imageId = 11272;
		const imageLine = encodeKitty("AAAA", { columns: 2, rows: 3, imageId, moveCursor: false });
		registerKittyImageMetadata({ imageId, columns: 2, rows: 3, widthPx: 100, heightPx: 100 });
		tui.addChild({ render: () => ["before", imageLine, "   | side", "   | side"], invalidate: () => {} });
		tui.addChild({ render: () => ["after", "end"], invalidate: () => {} });
		tui.start();
		await terminal.waitForRender();

		assert.strictEqual(tui.viewportTop, 3);
		assert.ok(
			terminal.events.some(
				(event) => event.type === "write" && event.data.includes("i=11272") && event.data.includes("y=66,h=34,r=1"),
			),
		);

		tui.stop();
	});

	it("keeps the selection highlight after a fake cursor cell", async () => {
		const terminal = new RecordingTerminal(20, 4);
		const tui = new TuiAltScreen(terminal);
		tui.addChild(new Text(`> ${renderFakeCursor("a")}bcd`, 0, 0));
		tui.start();
		await terminal.waitForRender();

		terminal.sendInput("\x1b[<0;1;1M");
		terminal.sendInput("\x1b[<32;6;1M");
		terminal.sendInput("\x1b[<3;6;1m");
		await terminal.waitForRender();

		assert.ok(
			terminal.events.some((event) => event.type === "write" && event.data.includes("\x1b[27m\x1b[7mbcd")),
			"selection inverse must be reapplied after the fake cursor ends",
		);

		tui.stop();
	});

	it("defers viewport keys to a focused list instead of scrolling the transcript (#7629)", async () => {
		const terminal = new VirtualTerminal(20, 6);
		const tui = new TuiAltScreen(terminal);
		const list = new SelectList(
			Array.from({ length: 12 }, (_, index) => ({ value: `item-${index}`, label: `item-${index}` })),
			3,
			{
				selectedPrefix: (text) => text,
				selectedText: (text) => text,
				description: (text) => text,
				scrollInfo: (text) => text,
				noMatch: (text) => text,
			},
		);
		tui.addChild(new Text(Array.from({ length: 12 }, (_, index) => `line ${index + 1}`).join("\n"), 0, 0));
		tui.addChild(list);
		tui.setFocus(list);
		tui.start();
		await terminal.waitForRender();
		const topBefore = tui.viewportTop;

		terminal.sendInput("\x1b[6~"); // PageDown
		terminal.sendInput("\x1b[1;5H"); // Ctrl+Home
		await terminal.waitForRender();
		assert.strictEqual(list.getSelectedItem()?.value, "item-3");
		assert.strictEqual(tui.viewportTop, topBefore);
		tui.stop();
	});

	it("gives viewport keys back to the transcript when editor autocomplete closes (#7629)", async () => {
		const terminal = new VirtualTerminal(40, 8);
		const tui = new TuiAltScreen(terminal);
		const editor = new Editor(tui, defaultEditorTheme);
		let submitted = "";
		editor.onSubmit = (text) => {
			submitted = text;
		};
		editor.setAutocompleteProvider({
			getSuggestions: async () => ({
				items: Array.from({ length: 12 }, (_, index) => ({
					value: `/command-${index}`,
					label: `command-${index}`,
				})),
				prefix: "/",
			}),
			applyCompletion: (lines, cursorLine, _cursorCol, item) => ({
				lines: lines.map((line, index) => (index === cursorLine ? item.value : line)),
				cursorLine,
				cursorCol: item.value.length,
			}),
		});
		tui.addChild(new Text(Array.from({ length: 30 }, (_, index) => `line ${index + 1}`).join("\n"), 0, 0));
		tui.addChild(editor);
		tui.setFocus(editor);
		tui.start();
		await terminal.waitForRender();

		terminal.sendInput("/");
		await new Promise((resolve) => setImmediate(resolve));
		await terminal.waitForRender();
		assert.strictEqual(editor.isShowingAutocomplete(), true);
		const topWithMenu = tui.viewportTop;
		terminal.sendInput("\x1b[6~"); // PageDown pages the menu
		await terminal.waitForRender();
		assert.strictEqual(tui.viewportTop, topWithMenu);

		terminal.sendInput("\r");
		await terminal.waitForRender();
		assert.strictEqual(submitted, "/command-5");
		assert.strictEqual(editor.isShowingAutocomplete(), false);
		const topWithoutMenu = tui.viewportTop;
		terminal.sendInput("\x1b[5~"); // PageUp scrolls the transcript again
		await terminal.waitForRender();
		assert.ok(tui.viewportTop < topWithoutMenu);
		tui.stop();
	});

	it("notifies the host when dragging the primary scrollbar to an edge", async () => {
		const terminal = new RecordingTerminal(10, 5);
		const boundaries: Array<[-1 | 1, "wheel" | "page" | "scrollbar"]> = [];
		const tui = new TuiAltScreen(terminal, undefined, undefined, {
			onScrollBoundary: (direction, source) => {
				boundaries.push([direction, source]);
				return true;
			},
		});
		const scrollView = new ScrollView(
			new Text(Array.from({ length: 20 }, (_, index) => `line ${index + 1}`).join("\n"), 0, 0),
			{ primary: true, scrollbar: "auto" },
		);
		tui.setLayoutRoot(scrollView);
		tui.start();
		await terminal.waitForRender();

		// A wheel event reveals the scrollbar and leaves its thumb at the top.
		terminal.sendInput("\x1b[<65;10;1M");
		await terminal.waitForRender();
		terminal.sendInput("\x1b[<0;10;1M");
		terminal.sendInput("\x1b[<32;10;5M");
		await terminal.waitForRender();
		assert.deepStrictEqual(boundaries, [[1, "scrollbar"]]);
		tui.stop();
	});

	it("chains unused wheel delta to an outer scroll view", async () => {
		const terminal = new VirtualTerminal(20, 4);
		const tui = new TuiAltScreen(terminal, undefined, undefined, { wheelScrollLines: 3 });
		const inner = new ScrollView(new Text("i1\ni2\ni3\ni4\ni5\ni6", 0, 0));
		const outer = new ScrollView(
			new VStack([{ component: inner, basis: 2 }, new Text("tail1\ntail2\ntail3\ntail4\ntail5", 0, 0)]),
			{ primary: true },
		);
		tui.setLayoutRoot(outer);
		tui.start();
		await terminal.waitForRender();

		terminal.sendInput("\x1b[<65;1;1M");
		await terminal.waitForRender();
		assert.strictEqual(inner.scrollTop, 3);
		assert.strictEqual(outer.scrollTop, 0);

		terminal.sendInput("\x1b[<65;1;1M");
		await terminal.waitForRender();
		assert.strictEqual(inner.scrollTop, 4);
		assert.strictEqual(outer.scrollTop, 2);
		tui.stop();
	});


	it("notifies the host when PageUp and wheel reach viewport boundaries", async () => {
		const terminal = new VirtualTerminal(20, 8);
		const boundaries: Array<[-1 | 1, "wheel" | "page" | "scrollbar"]> = [];
		const tui = new TuiAltScreen(terminal, undefined, undefined, {
			onScrollBoundary: (direction, source) => {
				boundaries.push([direction, source]);
				return true;
			},
		});
		tui.addChild(new Text(Array.from({ length: 20 }, (_, index) => `line ${index + 1}`).join("\n"), 0, 0));
		tui.start();
		await terminal.waitForRender();

		for (let press = 0; press < 4; press += 1) {
			terminal.sendInput("\x1b[57421u");
			await terminal.waitForRender();
		}
		assert.deepStrictEqual(boundaries, [[-1, "page"]]);

		terminal.sendInput("\x1b[<64;1;1M");
		await terminal.waitForRender();
		assert.deepStrictEqual(boundaries, [[-1, "page"], [-1, "wheel"]]);
		tui.stop();
	});

	it("supports configurable keyboard viewport navigation with four rows of page overlap", async () => {
		const terminal = new VirtualTerminal(20, 8);
		const tui = new TuiAltScreen(terminal);
		tui.addChild(new Text(Array.from({ length: 12 }, (_, index) => `line ${index + 1}`).join("\n"), 0, 0));
		tui.start();
		await terminal.waitForRender();

		terminal.sendInput("\x1b[57421u");
		terminal.sendInput("\x1b[57421;1:3u");
		await terminal.waitForRender();
		assert.deepStrictEqual(
			terminal.getViewport().map((line) => line.trimEnd()),
			["line 1", "line 2", "line 3", "line 4", "line 5", "line 6", "line 7", "line 8"],
		);

		terminal.sendInput("\x1b[57422u");
		terminal.sendInput("\x1b[57422;1:3u");
		await terminal.waitForRender();
		assert.deepStrictEqual(
			terminal.getViewport().map((line) => line.trimEnd()),
			["line 5", "line 6", "line 7", "line 8", "line 9", "line 10", "line 11", "line 12"],
		);

		terminal.sendInput("\x1b[7^");
		await terminal.waitForRender();
		assert.deepStrictEqual(
			terminal.getViewport().map((line) => line.trimEnd()),
			["line 1", "line 2", "line 3", "line 4", "line 5", "line 6", "line 7", "line 8"],
		);

		terminal.sendInput("\x1b[8^");
		await terminal.waitForRender();
		assert.deepStrictEqual(
			terminal.getViewport().map((line) => line.trimEnd()),
			["line 5", "line 6", "line 7", "line 8", "line 9", "line 10", "line 11", "line 12"],
		);

		tui.stop();
	});


	it("host semantic viewport actions can clear built-in transcript search", async () => {
		const terminal = new RecordingTerminal(60, 8);
		let claimed = false;
		let tui!: TuiAltScreen;
		tui = new TuiAltScreen(terminal, undefined, undefined, {
			onBeforeViewportInput: (data) => {
				if (data !== "\x1b[1;5F") return false;
				claimed = tui.clearSearch();
				return claimed;
			},
		});
		tui.addChild(new Text("needle in the transcript", 0, 0));
		tui.start();
		await terminal.waitForRender();

		terminal.sendInput("\x1b[102;6u");
		terminal.sendInput("needle");
		await terminal.waitForRender();
		// v0.85.1 renders the search query in the panel (the "Find in
		// transcript" placeholder is replaced once text is typed), so the
		// always-visible navigation hint proves the panel is open.
		assert.ok(terminal.getViewport().some((line) => line.includes("Shift+Enter")));

		terminal.sendInput("\x1b[1;5F");
		await terminal.waitForRender();
		assert.strictEqual(claimed, true);
		assert.ok(!terminal.getViewport().some((line) => line.includes("Shift+Enter")));
		tui.stop();
	});

	it("lets a focused overlay keep a host-claimed viewport key (X028 defer priority)", async () => {
		const terminal = new RecordingTerminal(60, 8);
		let claimed = false;
		const tui = new TuiAltScreen(terminal, undefined, undefined, {
			onBeforeViewportInput: (data) => {
				if (data !== "\x1b[1;5F") return false; // Ctrl+End
				claimed = true;
				return true;
			},
		});
		tui.addChild(new Text("transcript", 0, 0));
		tui.start();
		await terminal.waitForRender();

		// Without an overlay the seam claims the key.
		terminal.sendInput("\x1b[1;5F");
		await terminal.waitForRender();
		assert.strictEqual(claimed, true);

		// With a focused non-search overlay the SAME key must fall through
		// to the overlay (upstream shouldDeferViewportInputToOverlay
		// priority), never to the host seam.
		claimed = false;
		const received: string[] = [];
		const overlay = {
			render: () => ["OVERLAY"],
			handleInput: (data: string) => {
				received.push(data);
			},
			invalidate: () => {},
		};
		tui.showOverlay(overlay);
		await terminal.waitForRender();
		terminal.sendInput("\x1b[1;5F");
		await terminal.waitForRender();
		assert.strictEqual(claimed, false, "the host seam must not claim a key while a non-search overlay is focused");
		assert.deepStrictEqual(received, ["\x1b[1;5F"], "the focused overlay must receive the key");
		tui.stop();
	});

	it("scrolls the transcript by half a page with custom bindings", async () => {
		const originalKeybindings = getKeybindings();
		const terminal = new VirtualTerminal(20, 10);
		const tui = new TuiAltScreen(terminal);
		setKeybindings(
			new KeybindingsManager(TUI_KEYBINDINGS, {
				"tui.altScreen.halfPageUp": "ctrl+u",
				"tui.altScreen.halfPageDown": "ctrl+d",
			}),
		);
		try {
			tui.addChild(new Text(Array.from({ length: 30 }, (_, index) => `line ${index + 1}`).join("\n"), 0, 0));
			tui.start();
			await terminal.waitForRender();
			assert.strictEqual(tui.viewportTop, 20);

			terminal.sendInput("\x15");
			await terminal.waitForRender();
			assert.strictEqual(tui.viewportTop, 15);

			terminal.sendInput("\x04");
			await terminal.waitForRender();
			assert.strictEqual(tui.viewportTop, 20);
		} finally {
			tui.stop();
			setKeybindings(originalKeybindings);
		}
	});


	it("lets viewport navigation keys reach the focused component when nothing can scroll", async () => {
		const terminal = new VirtualTerminal(20, 10);
		const tui = new TuiAltScreen(terminal);
		// Content fits the viewport: the primary scroll view cannot scroll, so
		// navigation keys belong to the focused component (e.g. a full-screen
		// viewer mounted as the layout root with its own scrolling).
		const transcript = new ScrollView(new Text("fits", 0, 0), { follow: "end", primary: true });
		const editorInputs: string[] = [];
		const editor = {
			focused: false,
			render: () => ["editor"],
			invalidate: () => {},
			handleInput: (data: string) => editorInputs.push(data),
		};
		tui.setLayoutRoot(
			new VStack([
				{ component: transcript, basis: 0, grow: 1, minSize: 1 },
				{ component: editor, basis: 1, shrink: 0 },
			]),
		);
		tui.setFocus(editor);
		tui.start();
		await terminal.waitForRender();

		const inputs = ["\x1b[5~", "\x1b[6~", "\x1b[H", "\x1b[F"];
		for (const input of inputs) terminal.sendInput(input);
		await terminal.waitForRender();
		assert.strictEqual(transcript.scrollTop, 0);
		assert.deepStrictEqual(editorInputs, inputs);

		tui.stop();
	});


	it("fires onCellClick for a same-cell primary press+release without a drag", async () => {
		const terminal = new VirtualTerminal(20, 6);
		const clicks: Array<{ x: number; y: number }> = [];
		const tui = new TuiAltScreen(terminal, undefined, undefined, {
			onCellClick: (x, y) => clicks.push({ x, y }),
		});
		tui.start();
		await terminal.waitForRender();

		terminal.sendInput("\x1b[<0;5;3M"); // primary press (SGR 1-based)
		terminal.sendInput("\x1b[<0;5;3m"); // release at the same cell
		await terminal.waitForRender();
		// The callback receives 0-based screen coordinates.
		assert.deepStrictEqual(clicks, [{ x: 4, y: 2 }]);
		tui.stop();
	});

	it("does not fire onCellClick for a drag, a wheel, or a secondary button", async () => {
		const terminal = new VirtualTerminal(20, 6);
		const clicks: Array<{ x: number; y: number }> = [];
		const tui = new TuiAltScreen(terminal, undefined, undefined, {
			onCellClick: (x, y) => clicks.push({ x, y }),
		});
		tui.start();
		await terminal.waitForRender();

		terminal.sendInput("\x1b[<0;5;3M"); // press
		terminal.sendInput("\x1b[<0;9;3m"); // release elsewhere = a drag
		terminal.sendInput("\x1b[<64;5;3M"); // wheel up
		terminal.sendInput("\x1b[<2;5;3M"); // secondary press
		terminal.sendInput("\x1b[<2;5;3m"); // secondary release
		await terminal.waitForRender();
		assert.deepStrictEqual(clicks, []);
		tui.stop();
	});


	it("copies line-head selections verbatim without stripping leading spaces", async () => {
		const terminal = new RecordingTerminal(20, 5);
		const tui = new TuiAltScreen(terminal);
		tui.addChild(new Text("🐋  first line\n   second line\n    indented\nlast line", 0, 0));
		tui.start();
		await terminal.waitForRender();

		// Drag from (col 1, row 1) to (col 1, row 4): the selection covers
		// all four rows from their line heads. Leading spaces are content and
		// must be copied verbatim.
		terminal.sendInput("\x1b[<0;1;1M");
		terminal.sendInput("\x1b[<32;1;4M");
		terminal.sendInput("\x1b[<0;1;4m");
		await terminal.waitForRender();

		const expectedClipboard = Buffer.from("🐋  first line\n   second line\n    indented\nl").toString("base64");
		const clipboardWrites = terminal.events.filter(
			(event) => event.type === "write" && event.data.includes("\x1b]52;c;"),
		);
		assert.ok(
			clipboardWrites.some((event) => event.type === "write" && event.data.includes(`\x1b]52;c;${expectedClipboard}\x07`)),
			JSON.stringify(clipboardWrites),
		);
		tui.stop();
	});

	it("keeps leading spaces when the selection starts mid-line", async () => {
		const terminal = new RecordingTerminal(20, 4);
		const tui = new TuiAltScreen(terminal);
		tui.addChild(new Text("aa   second line", 0, 0));
		tui.start();
		await terminal.waitForRender();

		// Drag from (col 4, row 1) to (col 10, row 1): the selection starts
		// INSIDE the line — its leading spaces are content, not the emoji
		// column, and must be copied verbatim.
		terminal.sendInput("\x1b[<0;4;1M");
		terminal.sendInput("\x1b[<32;10;1M");
		terminal.sendInput("\x1b[<0;10;1m");
		await terminal.waitForRender();

		const expectedClipboard = Buffer.from("  secon").toString("base64");
		const clipboardWrites = terminal.events.filter(
			(event) => event.type === "write" && event.data.includes("\x1b]52;c;"),
		);
		assert.ok(
			clipboardWrites.some((event) => event.type === "write" && event.data.includes(`\x1b]52;c;${expectedClipboard}\x07`)),
			JSON.stringify(clipboardWrites),
		);
		tui.stop();

});

describe("TuiAltScreen viewport listener registration order (X043)", () => {
	it("registers the viewport listener in the constructor by default (host listeners see consumed scroll keys last)", async () => {
		const terminal = new VirtualTerminal(20, 4);
		const tui = new TuiAltScreen(terminal);
		const seen: string[] = [];
		tui.addInputListener((data) => {
			seen.push(data);
			return undefined;
		});
		const text = new Text(Array.from({ length: 10 }, (_, i) => `line ${i + 1}`).join("\n"), 0, 0);
		tui.setLayoutRoot(new VStack([{ component: new ScrollView(text, { follow: "end", primary: true }), basis: 0, grow: 1 }]));
		tui.start();
		await terminal.waitForRender();

		terminal.sendInput("\x1b[<64;1;1M"); // wheel up — the viewport consumes it
		await terminal.waitForRender();
		assert.strictEqual(seen.length, 0, "with the default order the viewport listener consumes wheel events before later host listeners");
		assert.ok(tui.viewportTop < 6, "the viewport actually scrolled");
		tui.stop();
	});

	it("deferViewportListener lets the host install its router FIRST", async () => {
		const terminal = new VirtualTerminal(20, 4);
		const tui = new TuiAltScreen(terminal, undefined, undefined, { deferViewportListener: true });
		const seen: string[] = [];
		tui.addInputListener((data) => {
			seen.push(data);
			return undefined;
		});
		tui.installViewportListener();
		const text = new Text(Array.from({ length: 10 }, (_, i) => `line ${i + 1}`).join("\n"), 0, 0);
		tui.setLayoutRoot(new VStack([{ component: new ScrollView(text, { follow: "end", primary: true }), basis: 0, grow: 1 }]));
		tui.start();
		await terminal.waitForRender();

		terminal.sendInput("\x1b[<64;1;1M"); // wheel up — the host listener now sees it first
		await terminal.waitForRender();
		assert.deepStrictEqual(seen, ["\x1b[<64;1;1M"], "the host router must see raw chunks before the viewport consumes them");
		assert.ok(tui.viewportTop < 6, "the unconsumed chunk still reaches the viewport and scrolls");
		tui.stop();
	});

	it("installViewportListener is idempotent", async () => {
		const terminal = new VirtualTerminal(20, 4);
		const tui = new TuiAltScreen(terminal, undefined, undefined, { deferViewportListener: true });
		tui.installViewportListener();
		tui.installViewportListener();
		const text = new Text(Array.from({ length: 10 }, (_, i) => `line ${i + 1}`).join("\n"), 0, 0);
		tui.setLayoutRoot(new VStack([{ component: new ScrollView(text, { follow: "end", primary: true }), basis: 0, grow: 1 }]));
		tui.start();
		await terminal.waitForRender();

		terminal.sendInput("\x1b[<64;1;1M");
		await terminal.waitForRender();
		// A duplicated viewport listener would scroll TWICE per wheel event.
		assert.strictEqual(tui.viewportTop, 5, "one wheel event must scroll exactly one line-step (no double listener)");
		tui.stop();
	});
});

	it("releases the selection press-time snapshot on focus-out (X018 lifecycle)", async () => {
		const terminal = new RecordingTerminal(20, 4);
		const tui = new TuiAltScreen(terminal);
		tui.addChild(new Text("alpha\nbeta\ngamma\ndelta", 0, 0));
		tui.start();
		await terminal.waitForRender();
		const snapshotOf = (): Set<unknown> | undefined =>
			(tui as unknown as { selectionPressDispatchComponents: Set<unknown> | undefined }).selectionPressDispatchComponents;

		// Press on empty space (row 4, below the text): the selection press
		// snapshots the reached set.
		terminal.sendInput("\x1b[<0;1;4M");
		await terminal.waitForRender();
		assert.ok(snapshotOf() !== undefined, "the selection press must snapshot the reached set");

		// Focus leaves mid-gesture: the snapshot must be released.
		terminal.sendInput("\x1b[O");
		await terminal.waitForRender();
		assert.equal(snapshotOf(), undefined, "focus-out must release the press-time snapshot");
		tui.stop();
	});

	it("releases the selection press-time snapshot on stop (X018 lifecycle)", async () => {
		const terminal = new RecordingTerminal(20, 4);
		const tui = new TuiAltScreen(terminal);
		tui.addChild(new Text("alpha\nbeta\ngamma\ndelta", 0, 0));
		tui.start();
		await terminal.waitForRender();
		const snapshotOf = (): Set<unknown> | undefined =>
			(tui as unknown as { selectionPressDispatchComponents: Set<unknown> | undefined }).selectionPressDispatchComponents;

		// Press on empty space (row 4, below the text): the selection press
		// snapshots the reached set.
		terminal.sendInput("\x1b[<0;1;4M");
		await terminal.waitForRender();
		assert.ok(snapshotOf() !== undefined, "the selection press must snapshot the reached set");

		// Stop mid-gesture: the snapshot must be released.
		tui.stop();
		assert.equal(snapshotOf(), undefined, "stop must release the press-time snapshot");
	});

	it("blocks transcript selection under an inert capturing overlay (X018 modal isolation)", async () => {
		const terminal = new RecordingTerminal(20, 4);
		const tui = new TuiAltScreen(terminal);
		tui.addChild(new Text("alpha\nbeta\ngamma\ndelta", 0, 0));
		tui.start();
		await terminal.waitForRender();
		// A plain Text overlay (no handleMouse) mounted over the transcript:
		// it is a capturing overlay, so a drag over it must NOT select/copy
		// the hidden underlying text.
		tui.showOverlay(new Text("overlay", 0, 0));
		await terminal.waitForRender();
		// Press on the overlay, drag, release.
		terminal.sendInput("\x1b[<0;1;1M");
		terminal.sendInput("\x1b[<32;8;2M");
		terminal.sendInput("\x1b[<3;8;2m");
		await terminal.waitForRender();
		const clipboardWrites = terminal.events.filter(
			(event) => event.type === "write" && event.data.includes("\x1b]52;c;"),
		);
		assert.equal(clipboardWrites.length, 0, "a drag over an inert capturing overlay must not copy the hidden background");
		tui.stop();
	});

	it("forwards focus and keyboard to an Input inside a plain Container overlay root (X051)", async () => {
		const terminal = new RecordingTerminal(20, 4);
		const tui = new TuiAltScreen(terminal);
		tui.addChild(new Text("alpha\nbeta\ngamma\ndelta", 0, 0));
		tui.start();
		await terminal.waitForRender();
		// A plain Container (no FocusForwardingFrame) as the overlay root,
		// containing a real Input: the public showOverlay contract must
		// reach the interactive child.
		const input = new Input();
		const root = new Container();
		root.addChild(input);
		tui.showOverlay(root);
		await terminal.waitForRender();
		// Press on the Input (the overlay's content row — the overlay
		// renders at screen row 1, so SGR row 2).
		terminal.sendInput("\x1b[<0;2;2M");
		terminal.sendInput("\x1b[<0;2;2m");
		await terminal.waitForRender();
		assert.strictEqual(input.focused, true, "the Input inside the Container root must receive the focused flag");
		// A key must reach the Input through the Container root.
		terminal.sendInput("x");
		await terminal.waitForRender();
		assert.strictEqual(input.getValue(), "x", "the Input must receive keyboard input through the Container root");
		tui.stop();
	});

	it("forwards focus and keyboard to the CLICKED child only in a multi-child Container overlay root (X051)", async () => {
		const terminal = new RecordingTerminal(20, 4);
		const tui = new TuiAltScreen(terminal);
		tui.addChild(new Text("alpha\nbeta\ngamma\ndelta", 0, 0));
		tui.start();
		await terminal.waitForRender();
		const first = new Input();
		const second = new Input();
		const root = new Container();
		root.addChild(first);
		root.addChild(second);
		tui.showOverlay(root);
		await terminal.waitForRender();
		// Press on the SECOND Input (the overlay renders two rows at screen
		// rows 1-2, so SGR row 3 hits the second child).
		terminal.sendInput("\x1b[<0;2;3M");
		terminal.sendInput("\x1b[<0;2;3m");
		await terminal.waitForRender();
		assert.strictEqual(second.focused, true, "the clicked Input must receive the focused flag");
		assert.strictEqual(first.focused, false, "the unclicked Input must NOT receive the focused flag");
		// A key must reach ONLY the clicked child.
		terminal.sendInput("x");
		await terminal.waitForRender();
		assert.strictEqual(second.getValue(), "x", "the clicked Input must receive the key");
		assert.strictEqual(first.getValue(), "", "the unclicked Input must NOT receive the key");
		tui.stop();
	});

	it("clears the previously focused child when another child is clicked in a multi-Input Container (X051)", async () => {
		const terminal = new RecordingTerminal(20, 4);
		const tui = new TuiAltScreen(terminal);
		tui.start();
		await terminal.waitForRender();
		const first = new Input();
		const second = new Input();
		const root = new Container();
		root.addChild(first);
		root.addChild(second);
		tui.showOverlay(root);
		await terminal.waitForRender();
		const rows = terminal
			.getViewport()
			.map((line, index) => ({ line, index }))
			.filter(({ line }) => line.includes(">"));
		assert.strictEqual(rows.length, 2, terminal.getViewport().join("\n"));
		// Click the bottom child, then the top child.
		terminal.sendInput(`\x1b[<0;2;${rows[1]!.index + 1}M`);
		terminal.sendInput(`\x1b[<0;2;${rows[1]!.index + 1}m`);
		await terminal.waitForRender();
		assert.strictEqual(second.focused, true);
		terminal.sendInput(`\x1b[<0;2;${rows[0]!.index + 1}M`);
		terminal.sendInput(`\x1b[<0;2;${rows[0]!.index + 1}m`);
		await terminal.waitForRender();
		assert.strictEqual(first.focused, true, "the clicked child must be focused");
		assert.strictEqual(second.focused, false, "the previously focused child must lose focus");
		const markerCount = root.render(20).join("").split(CURSOR_MARKER).length - 1;
		assert.strictEqual(markerCount, 1, "a multi-Input Container must expose exactly one cursor marker");
		tui.stop();
	});

	it("clears the previously focused child when another child is clicked in a multi-Input Box (X051)", async () => {
		const terminal = new RecordingTerminal(20, 6);
		const tui = new TuiAltScreen(terminal);
		tui.start();
		await terminal.waitForRender();
		const first = new Input();
		const second = new Input();
		const root = new Box();
		root.addChild(first);
		root.addChild(second);
		tui.showOverlay(root);
		await terminal.waitForRender();
		const rows = terminal
			.getViewport()
			.map((line, index) => ({ line, index }))
			.filter(({ line }) => line.includes(">"));
		assert.strictEqual(rows.length, 2, terminal.getViewport().join("\n"));
		terminal.sendInput(`\x1b[<0;2;${rows[1]!.index + 1}M`);
		terminal.sendInput(`\x1b[<0;2;${rows[1]!.index + 1}m`);
		await terminal.waitForRender();
		assert.strictEqual(second.focused, true);
		terminal.sendInput(`\x1b[<0;2;${rows[0]!.index + 1}M`);
		terminal.sendInput(`\x1b[<0;2;${rows[0]!.index + 1}m`);
		await terminal.waitForRender();
		assert.strictEqual(first.focused, true, "the clicked child must be focused");
		assert.strictEqual(second.focused, false, "the previously focused child must lose focus");
		const markerCount = root.render(20).join("").split(CURSOR_MARKER).length - 1;
		assert.strictEqual(markerCount, 1, "a multi-Input Box must expose exactly one cursor marker");
		tui.stop();
	});

	it("forwards focus and keyboard to an Input inside a plain Box overlay root (X051)", async () => {
		const terminal = new RecordingTerminal(20, 4);
		const tui = new TuiAltScreen(terminal);
		tui.addChild(new Text("alpha\nbeta\ngamma\ndelta", 0, 0));
		tui.start();
		await terminal.waitForRender();
		const input = new Input();
		const root = new Box();
		root.addChild(input);
		tui.showOverlay(root);
		await terminal.waitForRender();
		// The Box has default padding (1,1): the Input renders at the
		// content area. Press on the Input row.
		const viewport = terminal.getViewport();
		const inputRow = viewport.findIndex(line => line.includes(">"));
		assert.ok(inputRow >= 0, `input row missing:\n${viewport.join('\n')}`);
		terminal.sendInput(`\x1b[<0;2;${inputRow + 1}M`);
		terminal.sendInput(`\x1b[<0;2;${inputRow + 1}m`);
		await terminal.waitForRender();
		assert.strictEqual(input.focused, true, "the Input inside the Box root must receive the focused flag");
		terminal.sendInput("x");
		await terminal.waitForRender();
		assert.strictEqual(input.getValue(), "x", "the Input must receive keyboard input through the Box root");
		tui.stop();
	});

	it("cancels an in-flight selection gesture when the drag lands on a capturing overlay (X018 lifecycle)", async () => {
		const terminal = new RecordingTerminal(20, 4);
		const tui = new TuiAltScreen(terminal);
		tui.addChild(new Text("alpha\nbeta\ngamma\ndelta", 0, 0));
		tui.start();
		await terminal.waitForRender();
		tui.showOverlay(new Text("overlay", 0, 0));
		await terminal.waitForRender();
		const snapshotOf = (): Set<unknown> | undefined =>
			(tui as unknown as { selectionPressDispatchComponents: Set<unknown> | undefined }).selectionPressDispatchComponents;

		// Press OUTSIDE the overlay (row 0), drag INTO the overlay (row 1),
		// release on the overlay: the in-flight selection gesture must be
		// cancelled — no copy, no armed press state, no retained snapshot.
		terminal.sendInput("\x1b[<0;1;1M");
		terminal.sendInput("\x1b[<32;8;2M");
		terminal.sendInput("\x1b[<3;8;2m");
		await terminal.waitForRender();
		const clipboardWrites = terminal.events.filter(
			(event) => event.type === "write" && event.data.includes("\x1b]52;c;"),
		);
		assert.equal(clipboardWrites.length, 0, "a drag landing on a capturing overlay must not copy the background");
		assert.equal(snapshotOf(), undefined, "the in-flight selection snapshot must be released");
		const state = tui as unknown as { selectionPressActive: boolean };
		assert.equal(state.selectionPressActive, false, "the in-flight selection gesture must be cancelled");
		tui.stop();
	});

	it("clears children exactly once when a child dispose reenters clear (X007)", async () => {
		const box = new Box();
		const disposed: string[] = [];
		const reentrant = {
			render: () => [],
			invalidate: () => {},
			dispose: () => {
				disposed.push("reentrant");
				// Reenter: clear the box again while it is mid-clear.
				box.clear();
			},
		};
		const plain = {
			render: () => [],
			invalidate: () => {},
			dispose: () => {
				disposed.push("plain");
			},
		};
		box.addChild(reentrant);
		box.addChild(plain);
		box.clear();
		assert.deepStrictEqual(disposed, ["reentrant", "plain"], "each child must be disposed exactly once");
		assert.strictEqual(box.children.length, 0, "the box must be empty after clear");
	});

	it("cancels an in-flight scrollbar drag when the pointer lands on a capturing overlay (X018 lifecycle)", async () => {
		const terminal = new RecordingTerminal(10, 10);
		const tui = new TuiAltScreen(terminal);
		const scrollView = new ScrollView(
			new Text(Array.from({ length: 50 }, (_, index) => `line ${index + 1}`).join("\n"), 0, 0),
			{ primary: true, scrollbar: "always" },
		);
		tui.setLayoutRoot(scrollView);
		tui.start();
		await terminal.waitForRender();
		// Press on the track: starts a scrollbar drag.
		terminal.sendInput("\x1b[<0;10;6M");
		await terminal.waitForRender();
		assert.strictEqual(scrollView.scrollTop, 20);
		// A capturing overlay appears covering the scrollbar column; drag
		// onto it: the in-flight drag must be cancelled.
		tui.showOverlay(new Text("overlay", 9, 0));
		await terminal.waitForRender();
		terminal.sendInput("\x1b[<32;5;4M");
		await terminal.waitForRender();
		assert.strictEqual(scrollView.scrollTop, 20, "the drag must not scroll while the pointer is on the overlay");
		const state = tui as unknown as { scrollbarDrag: unknown };
		assert.strictEqual(state.scrollbarDrag, undefined, "the in-flight scrollbar drag must be cancelled when the pointer lands on the overlay");
		terminal.sendInput("\x1b[<0;5;4m");
		await terminal.waitForRender();
		tui.stop();
	});

	it("jumps a hidden auto scrollbar track on a stationary first press (X018)", async () => {
		const terminal = new RecordingTerminal(10, 5);
		const tui = new TuiAltScreen(terminal);
		const scrollView = new ScrollView(
			new Text(Array.from({ length: 20 }, (_, index) => `line ${index + 1}`).join("\n"), 0, 0),
			{ primary: true, scrollbar: "auto", scrollbarHideDelayMs: 20 },
		);
		tui.setLayoutRoot(scrollView);
		tui.start();
		await terminal.waitForRender();
		assert.strictEqual(scrollView.isScrollbarVisible, false);
		const before = scrollView.scrollTop;

		// A stationary FIRST press on the hidden track column must jump the
		// scroll position immediately (includeHiddenAuto on the press path) —
		// no hover reveal + second press needed.
		terminal.sendInput("\x1b[<0;10;3M");
		await terminal.waitForRender();
		assert.ok(scrollView.scrollTop > before, "the first press must jump the hidden auto scrollbar track");
		terminal.sendInput("\x1b[<0;10;3m");
		await terminal.waitForRender();
		tui.stop();
	});

	it("honors the showHardwareCursor constructor parameter (upstream v0.85.1 removed the PI_HARDWARE_CURSOR env knob)", async () => {
		const terminal = new RecordingTerminal(20, 4);
		const tui = new TuiAltScreen(terminal, true);
		tui.addChild(new Text("alpha\nbeta\ngamma\ndelta", 0, 0));
		tui.start();
		await terminal.waitForRender();
		assert.strictEqual(tui.getShowHardwareCursor(), true, "the constructor parameter must enable the hardware cursor");
		tui.setShowHardwareCursor(false);
		assert.strictEqual(tui.getShowHardwareCursor(), false, "setShowHardwareCursor must toggle the flag");
		tui.stop();
	});

	it("treats an Input under a Box root as mounted (X051 liveness)", async () => {
		const terminal = new RecordingTerminal(20, 4);
		const tui = new TuiAltScreen(terminal);
		tui.start();
		await terminal.waitForRender();
		const input = new Input();
		const root = new Box();
		root.addChild(input);
		tui.setLayoutRoot(root);
		await terminal.waitForRender();
		// The blocked-overlay focus restore path calls isComponentMounted:
		// an Input under a Box root must be reported as mounted (the
		// structural walk covers Box children, not just Container).
		const t = tui as unknown as { isComponentMounted(c: unknown): boolean };
		assert.strictEqual(t.isComponentMounted(input), true, "an Input under a Box root must be reported as mounted");
		tui.stop();
	});

	it("ignores the legacy PI_HARDWARE_CURSOR env knob (upstream v0.85.1 removed coding-agent config reads)", async () => {
		process.env.PI_HARDWARE_CURSOR = "1";
		try {
			const terminal = new RecordingTerminal(20, 4);
			const tui = new TuiAltScreen(terminal);
			tui.addChild(new Text("alpha\nbeta\ngamma\ndelta", 0, 0));
			tui.start();
			await terminal.waitForRender();
			assert.strictEqual(tui.getShowHardwareCursor(), false, "the legacy env knob must not control the default");
			tui.stop();
		} finally {
			delete process.env.PI_HARDWARE_CURSOR;
		}
	});

	it("keeps the replacement focused when an Input under a Box root blocks overlay focus (X051 liveness)", async () => {
		const terminal = new RecordingTerminal(20, 4);
		const tui = new TuiAltScreen(terminal);
		tui.start();
		await terminal.waitForRender();
		const input = new Input();
		const box = new Box();
		box.addChild(input);
		const a = new Text("a", 0, 0);
		const c = new Text("c", 0, 0);
		tui.addChild(box);
		tui.addChild(a);
		tui.addChild(c);
		const overlay = new Text("overlay", 0, 0);
		const r = new Text("r", 0, 0);
		// r is the current focus when the overlay appears: it becomes the
		// overlay's preFocus (the focus to restore when the overlay closes).
		tui.setFocus(r);
		tui.showOverlay(overlay);
		await terminal.waitForRender();
		// The overlay owns the focus while visible.
		assert.strictEqual(tui.getFocusedComponent(), overlay, "the overlay must own the focus while visible");
		// a blocks the overlay focus.
		tui.setFocus(a);
		assert.strictEqual(tui.getFocusedComponent(), a, "a must own the focus");
		// The Input under the Box root blocks it too: it must be reported
		// as MOUNTED (structural walk covers Box children), so the overlay
		// focus restore must NOT hijack the next focus.
		tui.setFocus(input);
		assert.strictEqual(tui.getFocusedComponent(), input, "the Input under the Box root must own the focus");
		// c must keep the focus — the blocked overlay must not regain it
		// because the Input was (wrongly) considered unmounted.
		tui.setFocus(c);
		assert.strictEqual(tui.getFocusedComponent(), c, "the replacement must keep the focus (Box subtree is live)");
		tui.stop();
	});

	it("releases the selection press-time snapshot when a scrollbar press ends the selection (X018 lifecycle)", async () => {
		const terminal = new RecordingTerminal(10, 5);
		const tui = new TuiAltScreen(terminal);
		const scrollView = new ScrollView(
			new Text(Array.from({ length: 20 }, (_, index) => `line ${index + 1}`).join("\n"), 0, 0),
			{ primary: true, scrollbar: "always" },
		);
		tui.setLayoutRoot(scrollView);
		tui.start();
		await terminal.waitForRender();
		const snapshotOf = (): Set<unknown> | undefined =>
			(tui as unknown as { selectionPressDispatchComponents: Set<unknown> | undefined }).selectionPressDispatchComponents;

		// A selection press on empty space snapshots the reached set.
		terminal.sendInput("\x1b[<0;1;1M");
		await terminal.waitForRender();
		assert.ok(snapshotOf() !== undefined, "the selection press must snapshot the reached set");

		// A scrollbar press ends the in-flight selection gesture: the
		// snapshot must be released too.
		terminal.sendInput("\x1b[<0;10;3M");
		await terminal.waitForRender();
		assert.equal(snapshotOf(), undefined, "the scrollbar press must release the selection press-time snapshot");
		terminal.sendInput("\x1b[<0;10;3m");
		await terminal.waitForRender();
		tui.stop();
	});

	it("forwards key releases to a wantsKeyRelease child through a Container overlay root (X051)", async () => {
		const terminal = new RecordingTerminal(20, 4);
		const tui = new TuiAltScreen(terminal);
		tui.addChild(new Text("alpha\nbeta\ngamma\ndelta", 0, 0));
		tui.start();
		await terminal.waitForRender();
		const received: string[] = [];
		const child = {
			wantsKeyRelease: true,
			render: () => ["child"],
			invalidate: () => {},
			handleMouse: (event: TuiMouseEvent) => (event.type === "press" ? { handled: true, focus: true } : undefined),
			handleInput: (data: string) => {
				received.push(data);
			},
		};
		const root = new Container();
		root.addChild(child);
		tui.showOverlay(root);
		await terminal.waitForRender();
		// Press on the child (the overlay renders at screen row 1).
		terminal.sendInput("\x1b[<0;2;2M");
		terminal.sendInput("\x1b[<0;2;2m");
		await terminal.waitForRender();
		assert.strictEqual(tui.getFocusedComponent(), root, "the Container root must own the focus");
		// A Kitty key release must reach the child through the container
		// root (the root forwards wantsKeyRelease).
		terminal.sendInput("\x1b[97;1:3u");
		await terminal.waitForRender();
		assert.deepStrictEqual(received, ["\x1b[97;1:3u"], "the wantsKeyRelease child must receive the key release");
		tui.stop();
	});

	it("forwards key releases to a wantsKeyRelease child through a Box overlay root (X051)", async () => {
		const terminal = new RecordingTerminal(20, 4);
		const tui = new TuiAltScreen(terminal);
		tui.addChild(new Text("alpha\nbeta\ngamma\ndelta", 0, 0));
		tui.start();
		await terminal.waitForRender();
		const received: string[] = [];
		const child = {
			wantsKeyRelease: true,
			render: () => ["child"],
			invalidate: () => {},
			handleMouse: (event: TuiMouseEvent) => (event.type === "press" ? { handled: true, focus: true } : undefined),
			handleInput: (data: string) => {
				received.push(data);
			},
		};
		const root = new Box();
		root.addChild(child);
		tui.showOverlay(root);
		await terminal.waitForRender();
		// Press on the child (the Box has default padding (1,1): the child
		// renders at screen row 1, col 1 = SGR row 2, col 2).
		terminal.sendInput("\x1b[<0;2;2M");
		terminal.sendInput("\x1b[<0;2;2m");
		await terminal.waitForRender();
		assert.strictEqual(tui.getFocusedComponent(), root, "the Box root must own the focus");
		// A Kitty key release must reach the child through the Box root.
		terminal.sendInput("\x1b[97;1:3u");
		await terminal.waitForRender();
		assert.deepStrictEqual(received, ["\x1b[97;1:3u"], "the wantsKeyRelease child must receive the key release");
		tui.stop();
	});

	it("drops a focused child replaced via direct children mutation in a Container (X051 liveness)", async () => {
		const terminal = new RecordingTerminal(20, 4);
		const tui = new TuiAltScreen(terminal);
		tui.addChild(new Text("alpha\nbeta\ngamma\ndelta", 0, 0));
		tui.start();
		await terminal.waitForRender();
		const first = new Input();
		const second = new Input();
		const root = new Container();
		root.addChild(first);
		tui.showOverlay(root);
		await terminal.waitForRender();
		// Press the Input: the Container forwards focus/input to it.
		terminal.sendInput("\x1b[<0;2;2M");
		terminal.sendInput("\x1b[<0;2;2m");
		await terminal.waitForRender();
		assert.strictEqual(first.focused, true, "the pressed Input must receive the focused flag");
		// Direct structural replacement (the public children mutation
		// contract): the old focused child is detached.
		root.children = [second];
		tui.requestRender();
		await terminal.waitForRender();
		// Keyboard input must NOT reach the detached child, and the
		// replacement must NOT silently inherit focus.
		terminal.sendInput("x");
		await terminal.waitForRender();
		assert.strictEqual(first.getValue(), "", "the detached child must not receive keyboard input");
		assert.strictEqual(second.getValue(), "", "the replacement must not implicitly receive keyboard input");
		assert.strictEqual(second.focused, false, "the replacement must not implicitly receive focus");
		// A fresh press names the new focus owner.
		terminal.sendInput("\x1b[<0;2;2M");
		terminal.sendInput("\x1b[<0;2;2m");
		await terminal.waitForRender();
		terminal.sendInput("x");
		await terminal.waitForRender();
		assert.strictEqual(second.getValue(), "x", "a fresh press must re-establish the focus owner");
		tui.stop();
	});

	it("drops a focused child replaced via direct children mutation in a Box (X051 liveness)", async () => {
		const terminal = new RecordingTerminal(20, 4);
		const tui = new TuiAltScreen(terminal);
		tui.addChild(new Text("alpha\nbeta\ngamma\ndelta", 0, 0));
		tui.start();
		await terminal.waitForRender();
		const first = new Input();
		const second = new Input();
		const root = new Box();
		root.addChild(first);
		tui.showOverlay(root);
		await terminal.waitForRender();
		// Press the Input (the Box has default padding (1,1): the child
		// renders at screen row 1, col 1 = SGR row 2, col 2).
		terminal.sendInput("\x1b[<0;2;2M");
		terminal.sendInput("\x1b[<0;2;2m");
		await terminal.waitForRender();
		assert.strictEqual(first.focused, true, "the pressed Input must receive the focused flag");
		// Direct structural replacement (the public children mutation
		// contract): the old focused child is detached.
		root.children = [second];
		tui.requestRender();
		await terminal.waitForRender();
		terminal.sendInput("x");
		await terminal.waitForRender();
		assert.strictEqual(first.getValue(), "", "the detached child must not receive keyboard input");
		assert.strictEqual(second.getValue(), "", "the replacement must not implicitly receive keyboard input");
		assert.strictEqual(second.focused, false, "the replacement must not implicitly receive focus");
		// A fresh press names the new focus owner.
		terminal.sendInput("\x1b[<0;2;2M");
		terminal.sendInput("\x1b[<0;2;2m");
		await terminal.waitForRender();
		terminal.sendInput("x");
		await terminal.waitForRender();
		assert.strictEqual(second.getValue(), "x", "a fresh press must re-establish the focus owner");
		tui.stop();
	});

	it("does not leak wantsKeyRelease from a detached focused child (X051 liveness)", async () => {
		const terminal = new RecordingTerminal(20, 4);
		const tui = new TuiAltScreen(terminal);
		tui.addChild(new Text("alpha\nbeta\ngamma\ndelta", 0, 0));
		tui.start();
		await terminal.waitForRender();
		const received: string[] = [];
		const first = {
			wantsKeyRelease: true,
			render: () => ["first"],
			invalidate: () => {},
			handleMouse: (event: TuiMouseEvent) => (event.type === "press" ? { handled: true, focus: true } : undefined),
			handleInput: (data: string) => {
				received.push(data);
			},
		};
		const second = {
			render: () => ["second"],
			invalidate: () => {},
			handleMouse: (event: TuiMouseEvent) => (event.type === "press" ? { handled: true, focus: true } : undefined),
			handleInput: (data: string) => {
				received.push(data);
			},
		};
		const root = new Container();
		root.addChild(first);
		tui.showOverlay(root);
		await terminal.waitForRender();
		terminal.sendInput("\x1b[<0;2;2M");
		terminal.sendInput("\x1b[<0;2;2m");
		await terminal.waitForRender();
		assert.strictEqual(root.wantsKeyRelease, true, "the pressed child's capability must forward");
		// Direct replacement: the detached child's capability must not leak.
		root.children = [second];
		tui.requestRender();
		await terminal.waitForRender();
		assert.strictEqual(root.wantsKeyRelease, undefined, "a detached child's wantsKeyRelease must not leak");
		tui.stop();
	});

	it("does not resurrect a stale focus owner after A→B→A replacement in a Container (X051 liveness)", async () => {
		const terminal = new RecordingTerminal(20, 4);
		const tui = new TuiAltScreen(terminal);
		tui.addChild(new Text("alpha\nbeta\ngamma\ndelta", 0, 0));
		tui.start();
		await terminal.waitForRender();
		const first = new Input();
		const second = new Input();
		const root = new Container();
		root.addChild(first);
		tui.showOverlay(root);
		await terminal.waitForRender();
		// Press the Input: the Container forwards focus/input to it.
		terminal.sendInput("\x1b[<0;2;2M");
		terminal.sendInput("\x1b[<0;2;2m");
		await terminal.waitForRender();
		assert.strictEqual(first.focused, true, "the pressed Input must receive the focused flag");
		// A → B + repaint: the paint itself must invalidate the old
		// forwarding identity (not lazily on the next keyboard event).
		root.children = [second];
		tui.requestRender();
		await terminal.waitForRender();
		// A → A again + repaint: the stale owner must NOT resurrect.
		root.children = [first];
		tui.requestRender();
		await terminal.waitForRender();
		terminal.sendInput("x");
		await terminal.waitForRender();
		assert.strictEqual(first.getValue(), "", "the stale focus owner must not resurrect on keyboard input");
		assert.strictEqual(first.focused, false, "the detached child must not keep the focused flag");
		// A fresh press names the new focus owner.
		terminal.sendInput("\x1b[<0;2;2M");
		terminal.sendInput("\x1b[<0;2;2m");
		await terminal.waitForRender();
		terminal.sendInput("x");
		await terminal.waitForRender();
		assert.strictEqual(first.getValue(), "x", "a fresh press must re-establish the focus owner");
		tui.stop();
	});

	it("does not resurrect a stale focus owner after A→B→A replacement in a Box (X051 liveness)", async () => {
		const terminal = new RecordingTerminal(20, 4);
		const tui = new TuiAltScreen(terminal);
		tui.addChild(new Text("alpha\nbeta\ngamma\ndelta", 0, 0));
		tui.start();
		await terminal.waitForRender();
		const first = new Input();
		const second = new Input();
		const root = new Box();
		root.addChild(first);
		tui.showOverlay(root);
		await terminal.waitForRender();
		// Press the Input (the Box has default padding (1,1): the child
		// renders at screen row 1, col 1 = SGR row 2, col 2).
		terminal.sendInput("\x1b[<0;2;2M");
		terminal.sendInput("\x1b[<0;2;2m");
		await terminal.waitForRender();
		assert.strictEqual(first.focused, true, "the pressed Input must receive the focused flag");
		root.children = [second];
		tui.requestRender();
		await terminal.waitForRender();
		root.children = [first];
		tui.requestRender();
		await terminal.waitForRender();
		terminal.sendInput("x");
		await terminal.waitForRender();
		assert.strictEqual(first.getValue(), "", "the stale focus owner must not resurrect on keyboard input");
		assert.strictEqual(first.focused, false, "the detached child must not keep the focused flag");
		// A fresh press names the new focus owner.
		terminal.sendInput("\x1b[<0;2;2M");
		terminal.sendInput("\x1b[<0;2;2m");
		await terminal.waitForRender();
		terminal.sendInput("x");
		await terminal.waitForRender();
		assert.strictEqual(first.getValue(), "x", "a fresh press must re-establish the focus owner");
		tui.stop();
	});

	it("clears the focused flag on removeChild/clear/dispose in a Container (X051 liveness)", async () => {
		const terminal = new RecordingTerminal(20, 4);
		const tui = new TuiAltScreen(terminal);
		tui.addChild(new Text("alpha\nbeta\ngamma\ndelta", 0, 0));
		tui.start();
		await terminal.waitForRender();
		const first = new Input();
		const root = new Container();
		root.addChild(first);
		tui.showOverlay(root);
		await terminal.waitForRender();
		terminal.sendInput("\x1b[<0;2;2M");
		terminal.sendInput("\x1b[<0;2;2m");
		await terminal.waitForRender();
		assert.strictEqual(first.focused, true, "the pressed Input must receive the focused flag");
		// removeChild: the detached child must not keep the focused flag
		// (IME/hardware-cursor state) — a re-mount elsewhere must not show
		// a stale CURSOR_MARKER.
		root.removeChild(first);
		assert.strictEqual(first.focused, false, "removeChild must clear the focused flag");
		// clear: same contract.
		const second = new Input();
		root.addChild(second);
		tui.requestRender();
		await terminal.waitForRender();
		terminal.sendInput("\x1b[<0;2;2M");
		terminal.sendInput("\x1b[<0;2;2m");
		await terminal.waitForRender();
		assert.strictEqual(second.focused, true, "the pressed Input must receive the focused flag");
		root.clear();
		assert.strictEqual(second.focused, false, "clear must clear the focused flag");
		// dispose: same contract.
		const third = new Input();
		root.addChild(third);
		tui.requestRender();
		await terminal.waitForRender();
		terminal.sendInput("\x1b[<0;2;2M");
		terminal.sendInput("\x1b[<0;2;2m");
		await terminal.waitForRender();
		assert.strictEqual(third.focused, true, "the pressed Input must receive the focused flag");
		root.dispose();
		assert.strictEqual(third.focused, false, "dispose must clear the focused flag");
		tui.stop();
	});

	it("clears the focused flag on removeChild/clear in a Box (X051 liveness)", async () => {
		const terminal = new RecordingTerminal(20, 4);
		const tui = new TuiAltScreen(terminal);
		tui.addChild(new Text("alpha\nbeta\ngamma\ndelta", 0, 0));
		tui.start();
		await terminal.waitForRender();
		const first = new Input();
		const root = new Box();
		root.addChild(first);
		tui.showOverlay(root);
		await terminal.waitForRender();
		terminal.sendInput("\x1b[<0;2;2M");
		terminal.sendInput("\x1b[<0;2;2m");
		await terminal.waitForRender();
		assert.strictEqual(first.focused, true, "the pressed Input must receive the focused flag");
		root.removeChild(first);
		assert.strictEqual(first.focused, false, "removeChild must clear the focused flag");
		const second = new Input();
		root.addChild(second);
		tui.requestRender();
		await terminal.waitForRender();
		terminal.sendInput("\x1b[<0;2;2M");
		terminal.sendInput("\x1b[<0;2;2m");
		await terminal.waitForRender();
		assert.strictEqual(second.focused, true, "the pressed Input must receive the focused flag");
		root.clear();
		assert.strictEqual(second.focused, false, "clear must clear the focused flag");
		tui.stop();
	});

	it("does not synthesize a click on a still-mounted overlay that moved (X018 painted-placement liveness)", async () => {
		const terminal = new RecordingTerminal(40, 20);
		const tui = new TuiAltScreen(terminal);
		tui.addChild(new Text("alpha\nbeta\ngamma\ndelta\nepsilon\nzeta\neta\ntheta\niota\nkappa\nlambda\nmu\nnu\nxi\nomicron\npi\nrho\nsigma\ntau\nupsilon", 0, 0));
		tui.start();
		await terminal.waitForRender();
		const changes: string[] = [];
		let expanded = false;
		const overlay: Component = {
			render: () => expanded
				? ["A", "description 1", "description 2", "description 3", "B"]
				: ["A", "B"],
			invalidate: () => {},
			handleMouse: (event: TuiMouseEvent) => {
				if (event.y !== (expanded ? 4 : 1)) return undefined;
				if (event.type === "press") {
					expanded = true;
					return { handled: true, focus: true };
				}
				if (event.type === "click") {
					changes.push("b");
					return { handled: true };
				}
				return undefined;
			},
		};
		tui.showOverlay(overlay, { anchor: "center" });
		await terminal.waitForRender();
		// Record B's absolute row.
		const view = terminal.getViewport();
		const rowB = view.findIndex(line => line.includes("B"));
		assert.ok(rowB >= 0, `B row missing:\n${view.join("\n")}`);
		// Press B: the component grows from two rows to five and the CENTERED
		// overlay moves up.
		terminal.sendInput(`\x1b[<0;2;${rowB + 1}M`);
		await terminal.waitForRender();
		const after = terminal.getViewport();
		const rowB2 = after.findIndex(line => line.includes("B"));
		assert.notEqual(rowB2, rowB, "B must move after the press repaint");
		// Release at the ORIGINAL absolute row: the synthetic click must
		// NOT activate B (the painted placement moved — the release cell
		// is no longer the pressed cell).
		terminal.sendInput(`\x1b[<0;2;${rowB + 1}m`);
		await terminal.waitForRender();
		assert.deepStrictEqual(changes, [], "the moved overlay must not receive the ghost click");
		// A fresh press+release at B's NEW row works.
		terminal.sendInput(`\x1b[<0;2;${rowB2 + 1}M`);
		terminal.sendInput(`\x1b[<0;2;${rowB2 + 1}m`);
		await terminal.waitForRender();
		assert.deepStrictEqual(changes, ["b"], "a fresh press at the new row must activate B");
		tui.stop();
	});

	it("synthesizes the click for a child nested inside a padded Box overlay root (X018 painted-placement)", async () => {
		const terminal = new RecordingTerminal(20, 6);
		const tui = new TuiAltScreen(terminal);
		tui.addChild(new Text("alpha\nbeta\ngamma\ndelta", 0, 0));
		tui.start();
		await terminal.waitForRender();
		const received: string[] = [];
		const child = {
			render: () => ["child"],
			invalidate: () => {},
			handleMouse: (event: TuiMouseEvent) => {
				if (event.type === "press") return { handled: true, focus: true };
				if (event.type === "click") {
					received.push("click");
					return { handled: true };
				}
				return undefined;
			},
		};
		const root = new Box();
		root.addChild(child);
		tui.showOverlay(root);
		await terminal.waitForRender();
		// The Box has default padding (1,1): the child renders at screen
		// row 2, col 1 (0-based) = SGR row 3, col 2.
		terminal.sendInput("\x1b[<0;2;3M");
		terminal.sendInput("\x1b[<0;2;3m");
		await terminal.waitForRender();
		assert.deepStrictEqual(received, ["click"], "the padded Box child must receive the synthetic click");
		tui.stop();
	});

	it("does not synthesize a click on a descendant that reflowed inside a stable overlay root (X018 painted-placement)", async () => {
		const terminal = new RecordingTerminal(40, 20);
		const tui = new TuiAltScreen(terminal);
		tui.addChild(new Text("alpha\nbeta\ngamma\ndelta\nepsilon\nzeta\neta\ntheta\niota\nkappa\nlambda\nmu\nnu\nxi\nomicron\npi\nrho\nsigma\ntau\nupsilon", 0, 0));
		tui.start();
		await terminal.waitForRender();
		const actions: string[] = [];
		const a = { render: () => ["A"], invalidate: () => {}, handleMouse: () => undefined };
		const b = {
			render: () => ["B"],
			invalidate: () => {},
			handleMouse: (event: TuiMouseEvent) => {
				if (event.type === "press") return { handled: true };
				if (event.type === "click") {
					actions.push("B action");
					return { handled: true };
				}
				return undefined;
			},
		};
		const c = { render: () => ["C1", "C2"], invalidate: () => {}, handleMouse: () => undefined };
		const root = new Container();
		root.addChild(a);
		root.addChild(b);
		root.addChild(c);
		tui.showOverlay(root, { anchor: "top-left" });
		await terminal.waitForRender();
		const rowB = terminal.getViewport().findIndex((line) => line.includes("B"));
		// Press B.
		terminal.sendInput(`\x1b[<0;2;${rowB + 1}M`);
		await terminal.waitForRender();
		// Repaint: A grows 1→2 rows, C shrinks 2→1 (the overlay ROOT
		// bounds stay identical), so B moves down one row.
		const a2 = { render: () => ["A1", "A2"], invalidate: () => {}, handleMouse: () => undefined };
		const c2 = { render: () => ["C1"], invalidate: () => {}, handleMouse: () => undefined };
		root.children = [a2, b, c2];
		tui.requestRender();
		await terminal.waitForRender();
		const rowB2 = terminal.getViewport().findIndex((line) => line.includes("B"));
		assert.notStrictEqual(rowB2, rowB, "B must have moved inside the stable root");
		// Release at the ORIGINAL cell: B must NOT activate.
		terminal.sendInput(`\x1b[<0;2;${rowB + 1}m`);
		await terminal.waitForRender();
		assert.deepStrictEqual(actions, [], "a descendant that reflowed must not receive the ghost click");
		// A fresh press+click at the NEW row works.
		terminal.sendInput(`\x1b[<0;2;${rowB2 + 1}M`);
		terminal.sendInput(`\x1b[<0;2;${rowB2 + 1}m`);
		await terminal.waitForRender();
		assert.deepStrictEqual(actions, ["B action"], "a fresh press at the new row must activate");
		tui.stop();
	});

	it("does not synthesize a click on a layout-root descendant that reflowed (X018 painted-placement)", async () => {
		const terminal = new RecordingTerminal(40, 20);
		const tui = new TuiAltScreen(terminal);
		tui.start();
		await terminal.waitForRender();
		const actions: string[] = [];
		let headerRows = 2;
		const header = {
			render: () => Array.from({ length: headerRows }, (_, index) => `H${index}`),
			invalidate: () => {},
			handleMouse: () => undefined,
		};
		const target = {
			render: () => ["T0", "T1", "T2"],
			invalidate: () => {},
			handleMouse: (event: TuiMouseEvent) => {
				if (event.type === "press") return { handled: true };
				if (event.type === "click") {
					actions.push(`row${event.y}`);
					return { handled: true };
				}
				return undefined;
			},
		};
		tui.setLayoutRoot(new VStack([header, target]));
		await terminal.waitForRender();
		const rowT1 = terminal.getViewport().findIndex((line) => line.includes("T1"));
		// Press T1 (physical row rowT1).
		terminal.sendInput(`\x1b[<0;2;${rowT1 + 1}M`);
		await terminal.waitForRender();
		// The header shrinks 2→1 rows: the target moves up one row.
		headerRows = 1;
		tui.requestRender();
		await terminal.waitForRender();
		const rowT1b = terminal.getViewport().findIndex((line) => line.includes("T1"));
		assert.notStrictEqual(rowT1b, rowT1, "the target must have reflowed");
		// Release at the ORIGINAL cell: the target must NOT receive a
		// click (the release cell is now a DIFFERENT row of the target).
		terminal.sendInput(`\x1b[<0;2;${rowT1 + 1}m`);
		await terminal.waitForRender();
		assert.deepStrictEqual(actions, [], "a reflowed layout-root descendant must not receive the ghost click");
		// A fresh press+click at the NEW row works.
		terminal.sendInput(`\x1b[<0;2;${rowT1b + 1}M`);
		terminal.sendInput(`\x1b[<0;2;${rowT1b + 1}m`);
		await terminal.waitForRender();
		assert.deepStrictEqual(actions, ["row1"], "a fresh press at the new row must activate the right row");
		tui.stop();
	});

	it("does not synthesize a click on an implicit-document child that reflowed (X018 painted-placement)", async () => {
		const terminal = new RecordingTerminal(40, 20);
		const tui = new TuiAltScreen(terminal);
		const actions: string[] = [];
		let headerRows = 2;
		const header = {
			render: () => Array.from({ length: headerRows }, (_, index) => `H${index}`),
			invalidate: () => {},
			handleMouse: () => undefined,
		};
		const target = {
			render: () => ["T0", "T1", "T2"],
			invalidate: () => {},
			handleMouse: (event: TuiMouseEvent) => {
				if (event.type === "press") return { handled: true };
				if (event.type === "click") {
					actions.push(`row${event.y}`);
					return { handled: true };
				}
				return undefined;
			},
		};
		// NO setLayoutRoot: the legacy implicit-document path — the direct
		// children accumulate vertically inside the implicit document, so
		// the target's screen origin is the document origin + its offset
		// within the TuiBase's child layout.
		tui.addChild(header);
		tui.addChild(target);
		tui.start();
		await terminal.waitForRender();
		const rowT1 = terminal.getViewport().findIndex((line) => line.includes("T1"));
		// Press T1 (physical row rowT1).
		terminal.sendInput(`\x1b[<0;2;${rowT1 + 1}M`);
		await terminal.waitForRender();
		// The header shrinks 2→1 rows: the target moves up one row.
		headerRows = 1;
		tui.requestRender();
		await terminal.waitForRender();
		const rowT1b = terminal.getViewport().findIndex((line) => line.includes("T1"));
		assert.notStrictEqual(rowT1b, rowT1, "the target must have reflowed");
		// Release at the ORIGINAL cell: the target must NOT receive a
		// click (the release cell is now a DIFFERENT row of the target).
		terminal.sendInput(`\x1b[<0;2;${rowT1 + 1}m`);
		await terminal.waitForRender();
		assert.deepStrictEqual(actions, [], "a reflowed implicit-document child must not receive the ghost click");
		// A fresh press+click at the NEW row works.
		terminal.sendInput(`\x1b[<0;2;${rowT1b + 1}M`);
		terminal.sendInput(`\x1b[<0;2;${rowT1b + 1}m`);
		await terminal.waitForRender();
		assert.deepStrictEqual(actions, ["row1"], "a fresh press at the new row must activate the right row");
		tui.stop();
	});

describe("resetTextSelection (upstream #9311 absorption)", () => {
	const lastClickOf = (tui: TuiAltScreen): unknown => (tui as unknown as { lastClick?: unknown }).lastClick;

	it("drops the active selection", async () => {
		const terminal = new RecordingTerminal(20, 4);
		const tui = new TuiAltScreen(terminal);
		tui.addChild(new Text("alpha\nbeta\ngamma\ndelta", 0, 0));
		tui.start();
		await terminal.waitForRender();

		// Drag-select two rows.
		terminal.sendInput("\x1b[<0;1;1M");
		terminal.sendInput("\x1b[<32;4;2M");
		terminal.sendInput("\x1b[<0;4;2m");
		await terminal.waitForRender();
		assert.strictEqual(tui.hasActiveSelection(), true, "the drag must leave an active selection");

		tui.resetTextSelection();
		assert.strictEqual(tui.hasActiveSelection(), false, "resetTextSelection must drop the selection");
		tui.stop();
	});

	it("drops the multi-click history a real click recorded", async () => {
		const terminal = new RecordingTerminal(20, 4);
		const tui = new TuiAltScreen(terminal);
		tui.addChild(new Text("alpha\nbeta\ngamma\ndelta", 0, 0));
		tui.start();
		await terminal.waitForRender();

		terminal.sendInput("\x1b[<0;1;1M");
		terminal.sendInput("\x1b[<0;1;1m");
		await terminal.waitForRender();
		assert.notStrictEqual(lastClickOf(tui), undefined, "a real click records the multi-click history");

		tui.resetTextSelection();
		assert.strictEqual(lastClickOf(tui), undefined, "resetTextSelection must drop the multi-click history");
		tui.stop();
	});

	it("keeps the multi-click window for a host repaint that does not replace the corpus (X068)", async () => {
		const terminal = new RecordingTerminal(20, 4);
		const tui = new TuiAltScreen(terminal);
		tui.addChild(new Text("alpha\nbeta\ngamma\ndelta", 0, 0));
		tui.start();
		await terminal.waitForRender();

		terminal.sendInput("\x1b[<0;2;1M");
		terminal.sendInput("\x1b[<0;2;1m");
		await terminal.waitForRender();
		assert.notStrictEqual(lastClickOf(tui), undefined, "a real click records the multi-click history");

		tui.resetTextSelection({ preserveClickHistory: true });
		assert.notStrictEqual(
			lastClickOf(tui),
			undefined,
			"an overlay repaint must not restart the double-click counting",
		);
		tui.stop();
	});

describe("TuiAltScreen overlay text selection (X068)", () => {
	/** A modal whose content is `lines`, framed exactly like the host's
	 * ResponsiveOverlayFrame when `framed` is set: one border row above and
	 * below, two chrome columns on each side. `insets` matches that chrome. */
	class FramedOverlay implements Component {
		readonly lines: string[];
		readonly insets: { top: number; right: number; bottom: number; left: number };
		mouse: string[] = [];
		framed: boolean;

		constructor(lines: string[], framed = true) {
			this.lines = lines;
			this.framed = framed;
			this.insets = { top: 1, right: 2, bottom: 1, left: 2 };
		}

		render(width: number): string[] {
			if (!this.framed) return this.lines;
			const inner = Math.max(1, width - 4);
			const out = [`╭${"─".repeat(Math.max(0, width - 2))}╮`];
			// Exactly the host frame's row shape: one border cell, one padding
			// cell, the content padded to the inner width, one padding cell, one
			// border cell.
			for (const line of this.lines) {
				const pad = Math.max(0, inner - visibleWidth(line));
				out.push(`│ ${line}${" ".repeat(pad)} │`);
			}
			out.push(`╰${"─".repeat(Math.max(0, width - 2))}╯`);
			return out;
		}

		invalidate(): void {}
	}

	/** The overlay's LAST PAINTED placement (the frame's own authoritative
	 * rectangle — never a re-measured live state). */
	function paintedBounds(handle: OverlayHandle): { row: number; col: number; width: number; height: number } {
		const bounds = handle.getBounds();
		assert.ok(bounds !== undefined, "the overlay must be painted");
		return bounds;
	}

	function framed(lines: string[], width = 24): FramedOverlay {
		const overlay = new FramedOverlay(lines);
		// render(width) paints exactly `width` cells; call it once so the test
		// can assert chrome positions before the real paint.
		overlay.render(width);
		return overlay;
	}

	it("selects only the visible overlay text and copies it with the content spaces preserved", async () => {
		const terminal = new RecordingTerminal(40, 12);
		const copied: string[] = [];
		const tui = new TuiAltScreen(terminal, undefined, undefined, {
			copySelection: async (text) => {
				copied.push(text);
				return true;
			},
		});
		tui.addChild(new Text("background alpha\nbackground beta", 0, 0));
		tui.start();
		await terminal.waitForRender();
		const overlay = framed(["Host: /ws/report.md", "  indented line", "third"]);
		const handle = tui.showOverlay(overlay, { width: 24, textSelectionInsets: overlay.insets });
		await terminal.waitForRender();

		const painted = paintedBounds(handle);
		// Row 1 of the frame is the top border, so content row 0 is painted.row+1.
		const contentRow = painted.row + 1;
		const contentCol = painted.col + 2;
		// Drag from the FIRST content cell to the LAST content cell of row two.
		const lastContentCol = contentCol + (painted.width - 4) - 1;
		terminal.sendInput(`\x1b[<0;${contentCol + 1};${contentRow + 1}M`);
		terminal.sendInput(`\x1b[<32;${lastContentCol + 1};${contentRow + 2}M`);
		terminal.sendInput(`\x1b[<0;${lastContentCol + 1};${contentRow + 2}m`);
		await terminal.waitForRender();

		// The frame pads every content row to its inner width, and an overlay
		// selection copies the PAINTED cells: the indent survives verbatim and
		// no transcript trimEnd/indent rule touches the text.
		assert.deepStrictEqual(copied, [
			"Host: /ws/report.md \n  indented line     ",
		]);
		tui.stop();
	});

	it("keeps drag and copy inside the content rectangle when the pointer leaves the overlay", async () => {
		const terminal = new RecordingTerminal(40, 14);
		const copied: string[] = [];
		const tui = new TuiAltScreen(terminal, undefined, undefined, {
			copySelection: async (text) => {
				copied.push(text);
				return true;
			},
		});
		tui.addChild(new Text("background alpha\nbackground beta\nbackground gamma", 0, 0));
		tui.start();
		await terminal.waitForRender();
		const overlay = framed(["first line", "second line", "third line"]);
		const handle = tui.showOverlay(overlay, { width: 24, textSelectionInsets: overlay.insets });
		await terminal.waitForRender();

		const painted = paintedBounds(handle);
		const firstRow = painted.row + 1;
		const lastRow = painted.row + painted.height - 2;
		const contentCol = painted.col + 2;
		// Press on the first content row, drag onto the BOTTOM-RIGHT cell of the
		// terminal (far outside the frame) and release: every point is clipped
		// into the content rectangle.
		terminal.sendInput(`\x1b[<0;${contentCol + 1};${firstRow + 1}M`);
		terminal.sendInput(`\x1b[<32;${terminal.columns};${terminal.rows}M`);
		terminal.sendInput(`\x1b[<0;${terminal.columns};${terminal.rows}m`);
		await terminal.waitForRender();

		// Every visible content row of the frame, and nothing below it.
		assert.deepStrictEqual(copied, [
			"first line          \nsecond line         \nthird line          ",
		]);
		assert.ok(
			terminal.getViewport().every((line) => !line.includes("background") || !line.includes("\x1b[7m")),
			"the background transcript must never join an overlay selection",
		);
		// The frame border cells were never part of the copied text.
		assert.ok(!copied.join("\n").includes("╭"), "the frame chrome must not be copied");
		void lastRow;
		tui.stop();
	});

	it("does not start a text selection for an overlay that did not opt in", async () => {
		const terminal = new RecordingTerminal(40, 12);
		const copied: string[] = [];
		const tui = new TuiAltScreen(terminal, undefined, undefined, {
			copySelection: async (text) => {
				copied.push(text);
				return true;
			},
		});
		tui.addChild(new Text("background alpha\nbackground beta", 0, 0));
		tui.start();
		await terminal.waitForRender();
		const overlay = framed(["Host: /ws/report.md", "third"]);
		const handle = tui.showOverlay(overlay, { width: 24 });
		await terminal.waitForRender();

		const painted = paintedBounds(handle);
		const row = painted.row + 1;
		const col = painted.col + 2;
		terminal.sendInput(`\x1b[<0;${col + 1};${row + 1}M`);
		terminal.sendInput(`\x1b[<32;${col + 8};${row + 1}M`);
		terminal.sendInput(`\x1b[<0;${col + 8};${row + 1}m`);
		await terminal.waitForRender();

		assert.deepStrictEqual(copied, [], "an ordinary overlay keeps the opaque modal block");
		assert.strictEqual(tui.hasActiveSelection(), false);
		tui.stop();
	});

	it("lets a component keep the press and its click, so no selection starts on a button", async () => {
		const terminal = new RecordingTerminal(40, 12);
		const copied: string[] = [];
		const clicks: string[] = [];
		const tui = new TuiAltScreen(terminal, undefined, undefined, {
			copySelection: async (text) => {
				copied.push(text);
				return true;
			},
		});
		tui.addChild(new Text("background alpha", 0, 0));
		tui.start();
		await terminal.waitForRender();
		const button = {
			render: () => ["[Copy path]"],
			invalidate: () => {},
			handleMouse: (event: TuiMouseEvent) => {
				if (event.type === "press") return { handled: true };
				if (event.type === "click") {
					clicks.push("copy");
					return { handled: true, render: true };
				}
				return undefined;
			},
		};
		const handle = tui.showOverlay(button, { width: 24, textSelectionInsets: { top: 0, right: 0, bottom: 0, left: 0 } });
		await terminal.waitForRender();

		const painted = paintedBounds(handle);
		terminal.sendInput(`\x1b[<0;${painted.col + 1};${painted.row + 1}M`);
		terminal.sendInput(`\x1b[<0;${painted.col + 1};${painted.row + 1}m`);
		await terminal.waitForRender();

		assert.deepStrictEqual(clicks, ["copy"], "a consuming component keeps its press and click");
		assert.deepStrictEqual(copied, [], "a button press must not copy text");
		tui.stop();
	});

	it("does not leak an unconsumed overlay click to host cell press/click callbacks (X068)", async () => {
		const terminal = new RecordingTerminal(40, 12);
		const hostEvents: string[] = [];
		const tui = new TuiAltScreen(terminal, undefined, undefined, {
			copySelection: async text => {
				void text;
				return true;
			},
			onCellPress: (x, y) => hostEvents.push(`press:${x},${y}`),
			onCellClick: (x, y) => hostEvents.push(`click:${x},${y}`),
		});
		tui.addChild(new Text("background alpha\nbackground beta", 0, 0));
		tui.start();
		await terminal.waitForRender();
		const overlay = framed(["Host: /ws/report.md", "third"]);
		const handle = tui.showOverlay(overlay, { width: 24, textSelectionInsets: overlay.insets });
		await terminal.waitForRender();
		const painted = paintedBounds(handle);
		const row = painted.row + 1;
		const col = painted.col + 4;
		// A same-cell press+release inside the selectable content: the overlay
		// component does not consume it, so it is the overlay's own selection
		// gesture and must stay a complete modal.
		terminal.sendInput(`\x1b[<0;${col + 1};${row + 1}M`);
		terminal.sendInput(`\x1b[<0;${col + 1};${row + 1}m`);
		await terminal.waitForRender();
		assert.deepStrictEqual(hostEvents, [], "the modal's own content click must not reach host cell callbacks");
		assert.strictEqual(
			(tui as unknown as { overlaySelectionOrigin: unknown }).overlaySelectionOrigin,
			undefined,
			"the same-cell click must clear the overlay selection origin",
		);
		// Positive control: after the overlay closes, a background cell click
		// still reaches the host callbacks.
		handle.hide();
		await terminal.waitForRender();
		terminal.sendInput("\x1b[<0;2;1M");
		terminal.sendInput("\x1b[<0;2;1m");
		await terminal.waitForRender();
		assert.deepStrictEqual(hostEvents, ["press:1,0", "click:1,0"]);
		tui.stop();
	});

	it("selects a word on double-click and the visible content row on triple-click", async () => {
		const terminal = new RecordingTerminal(40, 12);
		const copied: string[] = [];
		const tui = new TuiAltScreen(terminal, undefined, undefined, {
			copySelection: async (text) => {
				copied.push(text);
				return true;
			},
		});
		tui.addChild(new Text("background alpha", 0, 0));
		tui.start();
		await terminal.waitForRender();
		const overlay = framed(["see a/b-c.ts now", "second row"]);
		const handle = tui.showOverlay(overlay, { width: 24, textSelectionInsets: overlay.insets });
		await terminal.waitForRender();

		const painted = paintedBounds(handle);
		const row = painted.row + 1;
		const col = painted.col + 2;
		// One complete press+release = ONE click; a second complete click on the
		// same cell within the multi-click window is the double-click that
		// selects the word (the fork's own segmenter keeps `/` and `-`).
		const clickAt = (column: number) => {
			terminal.sendInput(`\x1b[<0;${column + 1};${row + 1}M`);
			terminal.sendInput(`\x1b[<0;${column + 1};${row + 1}m`);
		};
		// "a/b-c.ts" starts at column 4 of the content row.
		clickAt(col + 5);
		clickAt(col + 5);
		await terminal.waitForRender();
		assert.deepStrictEqual(copied, ["a/b-c.ts"], "the double-click word keeps the fork's path joiners");

		// A third complete click on the SAME word cell is the triple-click: the
		// whole VISIBLE content row, clipped to the frame's inner rectangle.
		clickAt(col + 5);
		await terminal.waitForRender();
		assert.deepStrictEqual(copied, ["a/b-c.ts", "see a/b-c.ts now    "]);
		// The triple-click row is the LAST one: no phantom row may follow it.
		assert.ok(!copied[1]!.startsWith("\n"), "the row selection starts at the visible row head");
		tui.stop();
	});

	it("never copies the frame chrome or the background on a row that is wider than the content", async () => {
		const terminal = new RecordingTerminal(60, 12);
		const copied: string[] = [];
		const tui = new TuiAltScreen(terminal, undefined, undefined, {
			copySelection: async (text) => {
				copied.push(text);
				return true;
			},
		});
		tui.addChild(new Text("X".repeat(59) + "\nY".repeat(59), 0, 0));
		tui.start();
		await terminal.waitForRender();
		const overlay = framed(["short"], 30);
		const handle = tui.showOverlay(overlay, { width: 30, textSelectionInsets: overlay.insets });
		await terminal.waitForRender();

		const painted = paintedBounds(handle);
		const row = painted.row + 1;
		// Drag from the first content cell past the overlay's RIGHT border and
		// onto the covered background: the range is clipped to the content box.
		terminal.sendInput(`\x1b[<0;${painted.col + 3};${row + 1}M`);
		terminal.sendInput(`\x1b[<32;${terminal.columns};${row + 1}M`);
		terminal.sendInput(`\x1b[<0;${terminal.columns};${row + 1}m`);
		await terminal.waitForRender();

		assert.deepStrictEqual(copied, ["short                     "]);
		assert.ok(!copied[0]!.includes("X"), "the covered background must never be copied");
		assert.ok(!copied[0]!.includes("│"), "the frame border must never be copied");
		tui.stop();
	});

	it("drops a live overlay selection when a newer overlay covers it", async () => {
		const terminal = new RecordingTerminal(40, 14);
		const copied: string[] = [];
		const tui = new TuiAltScreen(terminal, undefined, undefined, {
			copySelection: async (text) => {
				copied.push(text);
				return true;
			},
		});
		tui.addChild(new Text("background alpha", 0, 0));
		tui.start();
		await terminal.waitForRender();
		const overlay = framed(["first line", "second line"]);
		const handle = tui.showOverlay(overlay, { width: 24, textSelectionInsets: overlay.insets });
		await terminal.waitForRender();

		const painted = paintedBounds(handle);
		terminal.sendInput(`\x1b[<0;${painted.col + 3};${painted.row + 2}M`);
		await terminal.waitForRender();
		// A newer modal covers the region: the in-flight selection dies.
		const newer = new FramedOverlay(["modal"], false);
		tui.showOverlay(newer);
		await terminal.waitForRender();
		terminal.sendInput(`\x1b[<32;${painted.col + 8};${painted.row + 3}M`);
		terminal.sendInput(`\x1b[<0;${painted.col + 8};${painted.row + 3}m`);
		await terminal.waitForRender();

		assert.deepStrictEqual(copied, [], "a covered overlay selection must not copy");
		assert.strictEqual(tui.hasActiveSelection(), false);
		tui.stop();
	});

	it("refuses a release that arrives BEFORE the frame that covered the region is painted", async () => {
		const terminal = new RecordingTerminal(40, 14);
		const copied: string[] = [];
		const tui = new TuiAltScreen(terminal, undefined, undefined, {
			copySelection: async (text) => {
				copied.push(text);
				return true;
			},
		});
		tui.addChild(new Text("background alpha", 0, 0));
		tui.start();
		await terminal.waitForRender();
		const overlay = framed(["first line", "second line"]);
		const handle = tui.showOverlay(overlay, { width: 24, textSelectionInsets: overlay.insets });
		await terminal.waitForRender();

		const painted = paintedBounds(handle);
		const column = painted.col + 3;
		const row = painted.row + 2;
		terminal.sendInput(`\x1b[<0;${column + 1};${row + 1}M`);
		terminal.sendInput(`\x1b[<32;${column + 6};${row + 1}M`);
		await terminal.waitForRender();
		assert.strictEqual(tui.hasActiveSelection(), true, "fixture: the drag armed a selection");

		// A newer modal is mounted and the pointer is released IMMEDIATELY — no
		// frame is painted in between, so only the gesture path itself can notice
		// that the captured region is no longer the frontmost paint.
		tui.showOverlay(new FramedOverlay(["covering modal"], false));
		terminal.sendInput(`\x1b[<0;${column + 6};${row + 1}m`);
		await terminal.waitForRender();

		assert.deepStrictEqual(copied, [], "a covered region must never be copied");
		tui.stop();
	});

	it("retires a COMPLETED overlay selection on focus-out, stop and hide before the next paint", async () => {
		// The gesture is fully RELEASED first, so `selectionPressActive` is false:
		// this is the case the in-flight-only clearing missed. Every assertion
		// reads through the public sink (`getActiveSelectionText` via
		// `hasActiveSelection` / `copyActiveSelectionToClipboard`), because a
		// release-time check cannot cover a direct read.
		const armCompletedSelection = async (
			terminal: RecordingTerminal,
			tui: TuiAltScreen,
		): Promise<import("../src/tui.js").OverlayHandle> => {
			const overlay = framed(["first line", "second line"]);
			const handle = tui.showOverlay(overlay, { width: 24, textSelectionInsets: overlay.insets });
			await terminal.waitForRender();
			const painted = paintedBounds(handle);
			terminal.sendInput(`\x1b[<0;${painted.col + 3};${painted.row + 2}M`);
			terminal.sendInput(`\x1b[<32;${painted.col + 8};${painted.row + 2}M`);
			terminal.sendInput(`\x1b[<0;${painted.col + 8};${painted.row + 2}m`);
			await terminal.waitForRender();
			assert.strictEqual(tui.hasActiveSelection(), true, "fixture: the completed drag left a selection");
			return handle;
		};

		// (a) FOCUS-OUT after the release.
		{
			const terminal = new RecordingTerminal(40, 14);
			const tui = new TuiAltScreen(terminal, undefined, undefined, {
				copySelection: async () => true,
			});
			tui.addChild(new Text("background alpha", 0, 0));
			tui.start();
			await terminal.waitForRender();
			await armCompletedSelection(terminal, tui);
			terminal.sendInput("\x1b[O");
			await terminal.waitForRender();
			assert.strictEqual(tui.hasActiveSelection(), false, "focus-out retires a completed overlay selection");
			assert.strictEqual(
				await tui.copyActiveSelectionToClipboard(),
				false,
				"a retired overlay selection cannot be copied after focus-out",
			);
			tui.stop();
		}

		// (b) STOP after the release.
		{
			const terminal = new RecordingTerminal(40, 14);
			const tui = new TuiAltScreen(terminal, undefined, undefined, {
				copySelection: async () => true,
			});
			tui.addChild(new Text("background alpha", 0, 0));
			tui.start();
			await terminal.waitForRender();
			await armCompletedSelection(terminal, tui);
			tui.stop({ preserveScreen: true });
			assert.strictEqual(tui.hasActiveSelection(), false, "stop retires a completed overlay selection");
			assert.strictEqual(
				await tui.copyActiveSelectionToClipboard(),
				false,
				"a retired overlay selection cannot be copied after stop",
			);
		}

		// (c) HIDE, read BEFORE the next frame paints.
		{
			const terminal = new RecordingTerminal(40, 14);
			const tui = new TuiAltScreen(terminal, undefined, undefined, {
				copySelection: async () => true,
			});
			tui.addChild(new Text("background alpha", 0, 0));
			tui.start();
			await terminal.waitForRender();
			const handle = await armCompletedSelection(terminal, tui);
			handle.hide();
			// No await: the region is dead the instant the entry is hidden.
			assert.strictEqual(tui.hasActiveSelection(), false, "a hidden overlay's selection is not readable before the next paint");
			assert.strictEqual(
				await tui.copyActiveSelectionToClipboard(),
				false,
				"a hidden overlay's selection cannot be copied before the next paint",
			);
			tui.stop();
		}
	});

	it("keeps a COMPLETED BACKGROUND selection across focus-out (upstream #9311 semantics)", async () => {
		// Negative control for the fix above: the overlay-origin retirement must
		// not start clearing ordinary transcript selections.
		const terminal = new RecordingTerminal(40, 14);
		const copied: string[] = [];
		const tui = new TuiAltScreen(terminal, undefined, undefined, {
			copySelection: async (text) => {
				copied.push(text);
				return true;
			},
		});
		tui.addChild(new Text("background alpha", 0, 0));
		tui.start();
		await terminal.waitForRender();
		terminal.sendInput("\x1b[<0;1;2M");
		terminal.sendInput("\x1b[<32;12;2M");
		terminal.sendInput("\x1b[<0;12;2m");
		await terminal.waitForRender();
		assert.strictEqual(tui.hasActiveSelection(), true, "fixture: the background drag left a selection");
		terminal.sendInput("\x1b[O");
		await terminal.waitForRender();
		assert.strictEqual(tui.hasActiveSelection(), true, "a completed background selection survives focus-out");
		assert.strictEqual(await tui.copyActiveSelectionToClipboard(), true, "and it is still copyable");
		assert.strictEqual(copied.length >= 1, true, "the background text really reached the clipboard");
		tui.stop();
	});

	it("drops the overlay selection when the overlay moves or the screen resizes", async () => {
		const terminal = new RecordingTerminal(40, 14);
		const copied: string[] = [];
		const tui = new TuiAltScreen(terminal, undefined, undefined, {
			copySelection: async (text) => {
				copied.push(text);
				return true;
			},
		});
		tui.addChild(new Text("background alpha", 0, 0));
		tui.start();
		await terminal.waitForRender();
		const overlay = framed(["first line", "second line"]);
		const handle = tui.showOverlay(overlay, { width: 24, textSelectionInsets: overlay.insets });
		await terminal.waitForRender();

		const painted = paintedBounds(handle);
		terminal.sendInput(`\x1b[<0;${painted.col + 3};${painted.row + 2}M`);
		terminal.sendInput(`\x1b[<32;${painted.col + 9};${painted.row + 2}M`);
		await terminal.waitForRender();
		assert.strictEqual(tui.hasActiveSelection(), true, "fixture: a visible drag arm a selection");

		// The overlay grows, so its painted placement moves.
		overlay.lines.push("third line", "fourth line", "fifth line");
		tui.requestRender();
		await terminal.waitForRender();
		assert.strictEqual(tui.hasActiveSelection(), false, "a moved overlay retires the captured region");

		terminal.sendInput(`\x1b[<0;${painted.col + 9};${painted.row + 2}m`);
		await terminal.waitForRender();
		assert.deepStrictEqual(copied, [], "a release after the region retired must not copy");
		tui.stop();
	});

	it("clears the overlay selection through resetTextSelection", async () => {
		const terminal = new RecordingTerminal(40, 14);
		const copied: string[] = [];
		const tui = new TuiAltScreen(terminal, undefined, undefined, {
			copyOnSelect: false,
			copySelection: async (text) => {
				copied.push(text);
				return true;
			},
		});
		tui.addChild(new Text("background alpha", 0, 0));
		tui.start();
		await terminal.waitForRender();
		const overlay = framed(["first line", "second line"]);
		const handle = tui.showOverlay(overlay, { width: 24, textSelectionInsets: overlay.insets });
		await terminal.waitForRender();

		const painted = paintedBounds(handle);
		terminal.sendInput(`\x1b[<0;${painted.col + 3};${painted.row + 2}M`);
		terminal.sendInput(`\x1b[<32;${painted.col + 9};${painted.row + 2}M`);
		await terminal.waitForRender();
		assert.strictEqual(tui.hasActiveSelection(), true);

		tui.resetTextSelection();
		assert.strictEqual(tui.hasActiveSelection(), false, "resetTextSelection drops the overlay range");
		assert.strictEqual(await tui.copyActiveSelectionToClipboard(), false);
		assert.deepStrictEqual(copied, []);
		// The next release cannot resurrect the retired gesture.
		terminal.sendInput(`\x1b[<0;${painted.col + 9};${painted.row + 2}m`);
		await terminal.waitForRender();
		assert.deepStrictEqual(copied, []);
		tui.stop();
	});

	it("paints the highlight only inside the overlay content rectangle", async () => {
		const terminal = new RecordingTerminal(40, 12);
		const tui = new TuiAltScreen(terminal);
		tui.addChild(new Text("background alpha\nbackground beta", 0, 0));
		tui.start();
		await terminal.waitForRender();
		const overlay = framed(["first line", "second line"], 20);
		const handle = tui.showOverlay(overlay, { width: 20, textSelectionInsets: overlay.insets });
		await terminal.waitForRender();

		const painted = paintedBounds(handle);
		const row = painted.row + 1;
		terminal.sendInput(`\x1b[<0;${painted.col + 3};${row + 1}M`);
		terminal.sendInput(`\x1b[<32;${painted.col + 16};${row + 1}M`);
		await terminal.waitForRender();

		const highlightWrites = terminal.events.filter(
			(event) => event.type === "write" && event.data.includes("\x1b[7m"),
		);
		assert.ok(highlightWrites.length > 0, "the drag must paint an inverse highlight");
		// The inverse run must never include the frame's border glyph.
		for (const write of highlightWrites) {
			if (write.type !== "write") continue;
			assert.ok(
				!/\x1b\[7m[^\x1b]*[│╭╮╰╯]/.test(write.data),
				"the frame chrome must never be painted inverse",
			);
		}
		const background = terminal.events
			.filter((event) => event.type === "write")
			.map((event) => (event.type === "write" ? event.data : ""))
			.join("");
		assert.ok(
			!/\x1b\[7m[^\x1b]*background/.test(background),
			"the transcript behind the modal must never join the highlight",
		);
		tui.stop();
	});

	describe("image protocol override (X070)", () => {
		class KittyAnchor {
			show = true;
			private readonly imageId: number;
			constructor(imageId = 777) {
				this.imageId = imageId;
			}
			render(): string[] {
				return this.show
					? [`\x1b_Ga=p,i=${this.imageId},p=1,c=2,r=2,q=2;\x1b\\`, "", "tail"]
					: ["text", "", "tail"];
			}
			invalidate(): void {}
		}

		function writes(terminal: RecordingTerminal): string {
			return terminal.events
				.filter((event) => event.type === "write")
				.map((event) => (event.type === "write" ? event.data : ""))
				.join("");
		}

		it("keeps the process capability while an instance Kitty override is active (X080)", async () => {
			setCapabilities({ images: "iterm2", trueColor: true, hyperlinks: true });
			registerKittyImageMetadata({ imageId: 777, columns: 2, rows: 2, widthPx: 10, heightPx: 10 });
			try {
				const terminal = new RecordingTerminal(40, 8);
				const anchor = new KittyAnchor();
				const tui = new TuiAltScreen(terminal, undefined, undefined, { imageProtocolOverride: "kitty" });
				tui.addChild(anchor);
				tui.start();
				await terminal.waitForRender();
				assert.strictEqual(getCapabilities().images, "iterm2", "AltScreen no longer mutates the process capability");

				terminal.events.length = 0;
				anchor.show = false;
				tui.renderNow();
				const wire = writes(terminal);
				assert.ok(wire.includes("\x1b_Ga=d,d=a,q=2\x1b\\"), "Kitty placement cleanup is emitted");
				assert.ok(!wire.includes("\x1b[2J"), "the iTerm2 whole-screen branch is not used");

				tui.stop();
				assert.strictEqual(getCapabilities().images, "iterm2", "the process capability remains unchanged after stop");
			} finally {
				resetCapabilitiesCache();
			}
		});

		it("keeps the static capability behavior when no override is passed", async () => {
			setCapabilities({ images: null, trueColor: true, hyperlinks: false });
			registerKittyImageMetadata({ imageId: 778, columns: 2, rows: 2, widthPx: 10, heightPx: 10 });
			try {
				const terminal = new RecordingTerminal(40, 8);
				const anchor = new KittyAnchor(778);
				const tui = new TuiAltScreen(terminal);
				tui.addChild(anchor);
				tui.start();
				await terminal.waitForRender();

				terminal.events.length = 0;
				anchor.show = false;
				tui.renderNow();
				const wire = writes(terminal);
				assert.ok(!wire.includes("\x1b_Ga=d,d=a,q=2\x1b\\"), "no Kitty cleanup without the override");
				assert.ok(!wire.includes("\x1b[2J"), "no iTerm2 clear without an iTerm2 capability");
				tui.stop();
				assert.strictEqual(getCapabilities().images, null, "the process capability is untouched");
			} finally {
				resetCapabilitiesCache();
			}
		});

		it("honors an explicit null override instead of falling back to the static capability", async () => {
			setCapabilities({ images: "kitty", trueColor: true, hyperlinks: false });
			registerKittyImageMetadata({ imageId: 779, columns: 2, rows: 2, widthPx: 10, heightPx: 10 });
			try {
				const terminal = new RecordingTerminal(40, 8);
				const anchor = new KittyAnchor(779);
				const tui = new TuiAltScreen(terminal, undefined, undefined, { imageProtocolOverride: null });
				tui.addChild(anchor);
				tui.start();
				await terminal.waitForRender();

				terminal.events.length = 0;
				anchor.show = false;
				tui.renderNow();
				const wire = writes(terminal);
				assert.ok(!wire.includes("\x1b_Ga=d,d=a,q=2\x1b\\"), "explicit null suppresses the Kitty cleanup");
				assert.ok(!wire.includes("\x1b[2J"), "explicit null keeps the text-only branch");
				tui.stop();
				assert.strictEqual(getCapabilities().images, "kitty", "the process capability is untouched");
			} finally {
				resetCapabilitiesCache();
			}
		});
	});

	describe("trusted SIXEL screen port (X074)", () => {
		/** A complete DCS the port below is the only thing that may recognize. */
		const raster = (id: string): string => `\x1bP0;1;q"1;1;40;36#0;2;100;0;0${id}\x1b\\`;

		class RecordingSixelPort implements SixelScreenPort {
			readonly rasters = new Map<string, SixelScreenFootprint>();

			register(dcs: string, footprint: SixelScreenFootprint): string {
				this.rasters.set(dcs, footprint);
				return dcs;
			}

			footprint(line: string): SixelScreenFootprint | undefined {
				return this.rasters.get(line);
			}

			crop(line: string, _cropTopRows: number, _visibleRows: number): string | undefined {
				return line;
			}
			candidate(_line: string): undefined {
				return undefined;
			}

			reconcileVisible(_screen: object, _demands: readonly SixelVisibleCandidate[]): boolean {
				return false;
			}

			materialize(_line: string, _cropTopRows: number, _visibleRows: number): string | undefined {
				return undefined;
			}

			framePainted(_screen: object, _retained: readonly SixelFrameRaster[]): void {}
		}

		class Block {
			dcs: string | undefined;

			render(): string[] {
				return this.dcs === undefined ? ["image", "text"] : ["image", this.dcs, "", ""];
			}

			invalidate(): void {}
		}

		function wire(terminal: RecordingTerminal): string {
			return terminal.events
				.filter((event) => event.type === "write")
				.map((event) => (event.type === "write" ? event.data : ""))
				.join("");
		}

		it("writes every text row of the frame before the ONE raster", async () => {
			setCapabilities({ images: null, trueColor: true, hyperlinks: false });
			try {
				const terminal = new RecordingTerminal(40, 8);
				const port = new RecordingSixelPort();
				const tui = new TuiAltScreen(terminal, undefined, undefined, {
					imageProtocolOverride: "sixel",
					sixelScreen: port,
				});
				const block = new Block();
				tui.addChild(block);
				tui.start();
				await terminal.waitForRender();

				block.dcs = port.register(raster("A"), { columns: 4, rows: 3 });
				terminal.events.length = 0;
				tui.renderNow();
				await terminal.waitForRender();
				const output = wire(terminal);
				const anchorAt = output.indexOf(block.dcs);
				const textAt = output.indexOf("image");
				assert.ok(anchorAt >= 0, "the raster is painted");
				assert.ok(textAt >= 0, "the text row is repainted");
				assert.ok(textAt < anchorAt, "text first, pixels last");
				assert.ok(!output.includes("\x1b_G"), "no Kitty placement is emitted for a SIXEL frame");
				tui.stop();
			} finally {
				resetCapabilitiesCache();
			}
		});

		it("clears every old footprint row before the replacement text", async () => {
			setCapabilities({ images: null, trueColor: true, hyperlinks: false });
			try {
				const terminal = new RecordingTerminal(40, 8);
				const port = new RecordingSixelPort();
				const tui = new TuiAltScreen(terminal, undefined, undefined, {
					imageProtocolOverride: "sixel",
					sixelScreen: port,
				});
				const block = new Block();
				block.dcs = port.register(raster("B"), { columns: 4, rows: 3 });
				tui.addChild(block);
				tui.start();
				await terminal.waitForRender();

				const before = terminal.getViewport().map((line) => line.trimEnd());
				assert.deepStrictEqual(before.slice(0, 3), ["image", "", ""], "the block reserves three rows");

				block.dcs = undefined;
				terminal.events.length = 0;
				tui.renderNow();
				await terminal.waitForRender();
				const output = wire(terminal);
				assert.ok(!output.includes(raster("B")), "the retired raster is not repainted");
				const clears = (output.match(/\x1b\[3;1H\x1b\[2K/g) ?? []).length;
				assert.ok(clears >= 1, "the third (body) row is cleared by its own absolute row write");
				assert.deepStrictEqual(
					terminal.getViewport().map((line) => line.trimEnd()).slice(0, 3),
					["image", "text", ""],
					"no ghost row survives",
				);
				tui.stop();
			} finally {
				resetCapabilitiesCache();
			}
		});

		it("yields the block to a visible overlay and restores it afterwards", async () => {
			setCapabilities({ images: null, trueColor: true, hyperlinks: false });
			try {
				const terminal = new RecordingTerminal(40, 8);
				const port = new RecordingSixelPort();
				const tui = new TuiAltScreen(terminal, undefined, undefined, {
					imageProtocolOverride: "sixel",
					sixelScreen: port,
				});
				const block = new Block();
				const dcs = port.register(raster("C"), { columns: 4, rows: 3 });
				block.dcs = dcs;
				tui.addChild(block);
				tui.start();
				await terminal.waitForRender();
				assert.ok(wire(terminal).includes(dcs), "the block paints while nothing covers it");

				const overlay = { render: () => ["MODAL"], invalidate: () => {} };
				const handle = tui.showOverlay(overlay, { row: 1, col: 0, width: 10 });
				terminal.events.length = 0;
				tui.renderNow();
				await terminal.waitForRender();
				assert.ok(!wire(terminal).includes(dcs), "an overlay over the block wins the whole block");
				assert.ok(wire(terminal).includes("MODAL"), "the overlay itself is painted");

				tui.hideOverlay(handle);
				terminal.events.length = 0;
				tui.renderNow();
				await terminal.waitForRender();
				assert.ok(wire(terminal).includes(dcs), "the block returns when the overlay is gone");
				tui.stop();
			} finally {
				resetCapabilitiesCache();
			}
		});

		it("never slices a DCS wider than the terminal at the width clamp", async () => {
			setCapabilities({ images: null, trueColor: true, hyperlinks: false });
			try {
				const terminal = new RecordingTerminal(20, 6);
				const port = new RecordingSixelPort();
				const tui = new TuiAltScreen(terminal, undefined, undefined, {
					imageProtocolOverride: "sixel",
					sixelScreen: port,
				});
				// The DCS is ~300 visible characters wide in this 20-column screen; a
				// plain text clamp would cut the terminator off.
				const dcs = port.register(`${raster("PAD")}${"#0!40~".repeat(40)}`, { columns: 4, rows: 1 });
				const block: Component = { render: () => [dcs], invalidate: () => {} };
				tui.addChild(block);
				tui.start();
				await terminal.waitForRender();

				const firstFrame = wire(terminal);
				assert.ok(firstFrame.includes(dcs), "the whole command, including its ST, reaches the terminal");
				tui.stop();
			} finally {
				resetCapabilitiesCache();
			}
		});

		it("yields the anchor row to the jump-to-end indicator instead of wrapping the DCS", async () => {
			setCapabilities({ images: null, trueColor: true, hyperlinks: false });
			try {
				const terminal = new RecordingTerminal(40, 4);
				const port = new RecordingSixelPort();
				const dcs = port.register(raster("IND"), { columns: 4, rows: 1 });
				const scroll = new ScrollView(
					{
						render: () => ["one", "two", "three", "four", "five", "six", dcs],
						invalidate: () => {},
					},
					{ follow: "end", primary: true },
				);
				const tui = new TuiAltScreen(terminal, undefined, undefined, {
					imageProtocolOverride: "sixel",
					sixelScreen: port,
					scrollToEndIndicator: () => "Jump",
				});
				tui.setLayoutRoot(scroll);
				tui.start();
				await terminal.waitForRender();
				// Leave the end so the anchor is off screen, then come back: the frame
				// that re-shows it is the one where the indicator would land on it.
				scroll.scrollTo(1, { disableFollow: true });
				await terminal.waitForRender();
				terminal.events.length = 0;
				scroll.scrollTo(3, { disableFollow: true });
				tui.renderNow();
				await terminal.waitForRender();

				const text = wire(terminal);
				assert.ok(text.includes(dcs), "the command is painted again, intact");
				assert.ok(!text.includes("Jump"), "the indicator yields the row rather than splicing the command");
				tui.stop();
			} finally {
				resetCapabilitiesCache();
			}
		});

		it("a selection across a block never wraps its DCS and never copies it", async () => {
			setCapabilities({ images: null, trueColor: true, hyperlinks: false });
			try {
				const terminal = new RecordingTerminal(40, 10);
				const port = new RecordingSixelPort();
				const dcs = port.register(raster("SEL"), { columns: 4, rows: 1 });
				let copied: string | undefined;
				const tui = new TuiAltScreen(terminal, undefined, undefined, {
					imageProtocolOverride: "sixel",
					sixelScreen: port,
					copySelection: async (text) => {
						copied = text;
					},
				});
				const block: Component = {
					render: () => ["top", dcs, "bottom", "more"],
					invalidate: () => {},
				};
				tui.addChild(block);
				tui.installViewportListener();
				tui.start();
				await terminal.waitForRender();
				const initialWire = wire(terminal);
				assert.ok(initialWire.includes(dcs), "the command was painted intact before the gesture");

				// Press on the row above the raster and drag past it: the range spans the
				// anchor, which a plain text pass would highlight (and splice).
				terminal.events.length = 0;
				terminal.sendInput("\x1b[<0;2;1M");
				terminal.sendInput("\x1b[<32;2;4M");
				terminal.sendInput("\x1b[<0;2;4m");
				await terminal.waitForRender();

				const selectionFrame = wire(terminal);
				assert.strictEqual(
					selectionFrame.includes("\x1bP"),
					false,
					"the selection pass leaves the anchor row untouched (a splice would re-emit a fragment)",
				);
				if (copied !== undefined) {
					assert.strictEqual(copied.includes("\x1bP"), false, "the copied text never contains the command");
					assert.strictEqual(copied.includes(dcs), false);
				}
				tui.stop();
			} finally {
				resetCapabilitiesCache();
			}
		});

		it("rewrites every row the SIXEL clear pass erased, even unchanged text (E3)", async () => {
			setCapabilities({ images: null, trueColor: true, hyperlinks: false });
			try {
				const terminal = new RecordingTerminal(40, 8);
				const port = new RecordingSixelPort();
				const dcs = port.register(raster("A"), { columns: 4, rows: 3 });
				let secondRow = "kept-1";
				// The anchor declares a three-row footprint; rows 2 and 3 carry text. A
				// scrollbar cell or a border inside the block has exactly this shape.
				const block: Component = {
					render: () => [dcs, secondRow, "kept-2"],
					invalidate: () => {},
				};
				const tui = new TuiAltScreen(terminal, undefined, undefined, {
					imageProtocolOverride: "sixel",
					sixelScreen: port,
				});
				tui.addChild(block);
				tui.start();
				await terminal.waitForRender();
				assert.deepStrictEqual(
					terminal.getViewport().slice(0, 3).map((line) => line.trimEnd()),
					["", "kept-1", "kept-2"],
					"the first frame paints the command and the text rows",
				);

				// Only row 2 changes. The anchor line is untouched, so the alt screen does
				// NOT take a full text pass (`imagesNeedRedraw` is false); the clear pass
				// still erases the whole footprint, so row 3 must be written again.
				secondRow = "kept-1x";
				terminal.events.length = 0;
				tui.renderNow();
				await terminal.waitForRender();
				assert.deepStrictEqual(
					terminal.getViewport().slice(0, 3).map((line) => line.trimEnd()),
					["", "kept-1x", "kept-2"],
					"the unchanged row inside the cleared footprint is redrawn",
				);
				assert.ok(wire(terminal).includes("kept-2"), "row 3 was written in this frame");
				tui.stop();
			} finally {
				resetCapabilitiesCache();
			}
		});

		it("never indexes a trusted DCS, so a command substring finds nothing", async () => {
			setCapabilities({ images: null, trueColor: true, hyperlinks: false });
			try {
				const terminal = new RecordingTerminal(60, 6);
				const port = new RecordingSixelPort();
				const dcs = port.register(raster("SEARCH"), { columns: 4, rows: 1 });
				const tui = new TuiAltScreen(terminal, undefined, undefined, {
					imageProtocolOverride: "sixel",
					sixelScreen: port,
				});
				tui.addChild({ render: () => ["needle above", dcs, "needle below"], invalidate: () => {} });
				tui.start();
				await terminal.waitForRender();

				// Positive control: the visible text is searchable.
				terminal.sendInput("\x1b[102;6u");
				terminal.sendInput("needle");
				await terminal.waitForRender();
				assert.ok(terminal.getViewport().some((line) => line.includes("1/2")), "the visible text is indexed");

				// A DCS substring must NOT match: `ESC P` is not a recognized ANSI
				// sequence, so the raw bytes would otherwise be in the corpus.
				terminal.sendInput("\x1b[102;6u");
				terminal.sendInput("80;36");
				await terminal.waitForRender();
				const viewport = terminal.getViewport();
				assert.ok(!viewport.some((line) => /\d+\/\d+/.test(line)), `no match counter for a command substring: ${JSON.stringify(viewport)}`);
				tui.stop();
			} finally {
				resetCapabilitiesCache();
			}
		});

		/** The LAST synchronized frame only: an earlier write in the same action
		 *  must not satisfy a later frame that dropped the raster. */
		function lastFrame(terminal: RecordingTerminal): string {
			const all = wire(terminal);
			const start = all.lastIndexOf("\x1b[?2026h");
			return start === -1 ? all : all.slice(start);
		}

		it("auto scrollbar hover does not retire a trusted SIXEL block", async () => {
			setCapabilities({ images: null, trueColor: true, hyperlinks: false });
			try {
				const terminal = new RecordingTerminal(40, 8);
				const port = new RecordingSixelPort();
				const dcs = port.register(raster("H"), { columns: 4, rows: 3 });
				const scroll = new ScrollView(
					{
						render: () => ["header", dcs, "", "", "tail-1", "tail-2", "tail-3", "tail-4", "tail-5", "tail-6"],
						invalidate: () => {},
					},
					{ primary: true, follow: "none", scrollbar: "auto", scrollbarHideDelayMs: 20 },
				);
				const tui = new TuiAltScreen(terminal, undefined, undefined, {
					imageProtocolOverride: "sixel",
					sixelScreen: port,
				});
				tui.setLayoutRoot(scroll);
				tui.start();
				await terminal.waitForRender();
				assert.ok(wire(terminal).includes(dcs), "the initial frame paints the trusted raster");
				const fakeDcs = "\x1bP0;1;q\"1;1;40;6#0;2;100;0;0FAKE\x1b\\";
				assert.strictEqual(port.footprint(fakeDcs), undefined, "an unregistered lookalike is never a trusted footprint");

				// A real SGR hover on the rightmost track column really shows the
				// transient auto scrollbar; the raster must not be retired.
				terminal.events.length = 0;
				terminal.sendInput("\x1b[<35;40;3M");
				await terminal.waitForRender();
				assert.strictEqual(scroll.isScrollbarActive, true, "the auto scrollbar is hovered");
				assert.strictEqual(scroll.isScrollbarVisible, true, "the transient auto scrollbar is visible");
				assert.ok(lastFrame(terminal).includes(dcs), "hovering the scrollbar keeps the full trusted DCS in the latest frame");

				// A real press + drag + release on the bar may scroll the viewport, but
				// must not corrupt or fabricate the raster.
				terminal.events.length = 0;
				terminal.sendInput("\x1b[<0;40;2M");
				terminal.sendInput("\x1b[<32;40;4M");
				await terminal.waitForRender();
				terminal.sendInput("\x1b[<0;40;4m");
				await terminal.waitForRender();
				assert.ok(scroll.scrollTop >= 0, "the drag keeps a valid scroll position");
				assert.ok(lastFrame(terminal).includes(dcs), "the still-visible block is repainted after the drag");

				// Leaving the track hides the transient bar; the image survives.
				terminal.events.length = 0;
				terminal.sendInput("\x1b[<35;10;3M");
				// reason: the ScrollView auto-hide contract under test is 20 ms.
				await new Promise((resolve) => setTimeout(resolve, 40));
				await terminal.waitForRender();
				assert.strictEqual(scroll.isScrollbarVisible, false, "the transient bar auto-hid");
				assert.ok(lastFrame(terminal).includes(dcs), "the raster survives the bar's auto hide");
				tui.stop();
			} finally {
				resetCapabilitiesCache();
			}
		});

		it("never replays a SIXEL DCS into the main screen's restored document", async () => {
			setCapabilities({ images: null, trueColor: true, hyperlinks: false });
			try {
				const terminal = new RecordingTerminal(40, 8);
				const port = new RecordingSixelPort();
				const tui = new TuiAltScreen(terminal, undefined, undefined, {
					imageProtocolOverride: "sixel",
					sixelScreen: port,
				});
				const block = new Block();
				const dcs = port.register(raster("D"), { columns: 4, rows: 3 });
				block.dcs = dcs;
				tui.addChild(block);
				tui.start();
				await terminal.waitForRender();

				terminal.events.length = 0;
				tui.stop();
				const leftAltScreen = wire(terminal);
				assert.ok(!leftAltScreen.includes(dcs), "the alt screen's exit projection drops the raster");
				assert.ok(leftAltScreen.includes("image"), "its identity row is still restored as text");
			} finally {
				resetCapabilitiesCache();
			}
		});
	});
});
});

describe("TuiAltScreen logical transcript selection (X081)", () => {
	async function logicalCopy(source: string, paddingX: number, drag: [number, number, number, number], columns = 16): Promise<string[]> {
		const terminal = new VirtualTerminal(columns, 8);
		const copied: string[] = [];
		const tui = new TuiAltScreen(terminal, false, undefined, {
			copySelection: async text => {
				copied.push(text);
				return true;
			},
		});
		try {
			tui.setLayoutRoot(new ScrollView(new Text(source, paddingX, 0), { primary: true, selectionCopy: "logical" }));
			tui.start();
			await terminal.waitForRender();
			const [pressCol, pressRow, releaseCol, releaseRow] = drag;
			terminal.sendInput(`\x1b[<0;${pressCol};${pressRow}M`);
			terminal.sendInput(`\x1b[<32;${releaseCol};${releaseRow}M`);
			terminal.sendInput(`\x1b[<0;${releaseCol};${releaseRow}m`);
			await terminal.waitForRender();
			return copied;
		} finally {
			tui.stop();
		}
	}

	it("copies the logical paragraph and restores the soft-wrap whitespace instead of padding", async () => {
		const copied = await logicalCopy("abcdefghijk  xyz", 0, [1, 1, 4, 2], 12);
		assert.deepEqual(copied, ["abcdefghijk  xyz"]);
	});

	it("excludes Text padding and preserves real leading and trailing content spaces", async () => {
		const copied = await logicalCopy("  indented  ", 2, [1, 1, 20, 1], 20);
		assert.deepEqual(copied, ["  indented  "]);
	});

	it("keeps hard newlines and a real blank line distinct from a soft wrap", async () => {
		const copied = await logicalCopy("alpha\n\nbeta", 0, [1, 1, 5, 3]);
		assert.deepEqual(copied, ["alpha\n\nbeta"]);
	});

	it("handles wide graphemes at partial and padding-only endpoints", async () => {
		const forward = await logicalCopy("中abc", 2, [1, 1, 6, 1], 16);
		const reverse = await logicalCopy("中abc", 2, [6, 1, 1, 1], 16);
		const paddingOnly = await logicalCopy("中abc", 2, [1, 1, 2, 1], 16);
		assert.deepEqual(forward, ["中ab"]);
		assert.deepEqual(reverse, ["中ab"]);
		assert.deepEqual(paddingOnly, []);
	});

	it("rejects a stale logical range after its displayed occurrences are replaced", async () => {
		const terminal = new VirtualTerminal(16, 8);
		const copied: string[] = [];
		const text = new Text("alpha\nbeta", 0, 0);
		const tui = new TuiAltScreen(terminal, false, undefined, {
			copySelection: async value => {
				copied.push(value);
				return true;
			},
		});
		try {
			tui.setLayoutRoot(new ScrollView(text, { primary: true, selectionCopy: "logical" }));
			tui.start();
			await terminal.waitForRender();
			terminal.sendInput("\x1b[<0;1;1M");
			terminal.sendInput("\x1b[<32;5;2M");
			text.setText("gamma\ndelta");
			tui.requestRender();
			await terminal.waitForRender();
			terminal.sendInput("\x1b[<0;5;2m");
			await terminal.waitForRender();
			assert.deepEqual(copied, []);
		} finally {
			tui.stop();
		}
	});

	it("keeps the hard newline for an ANSI-styled deep indent in logical copy", async () => {
		const copied = await logicalCopy("\x1b[32mfoo\n       bar\x1b[39m", 0, [1, 1, 4, 2], 6);
		assert.deepEqual(copied, ["foo\n       bar"]);
	});

	it("does not leak a first-line overwide ANSI indent as a join", async () => {
		const copied = await logicalCopy("\x1b[32m       \x1b[0mworld", 0, [1, 1, 5, 1], 6);
		assert.deepEqual(copied, ["world"]);
	});

	it("keeps the hard newline between independently rendered Text records", async () => {
		const terminal = new VirtualTerminal(6, 6);
		const copied: string[] = [];
		const tui = new TuiAltScreen(terminal, false, undefined, {
			copySelection: async text => {
				copied.push(text);
				return true;
			},
		});
		try {
			tui.setLayoutRoot(
				new ScrollView(
					new Text("alpha", 0, 0, undefined, undefined, ["alpha", "\x1b[32m       \x1b[0mbeta"]),
					{ primary: true, selectionCopy: "logical" },
				),
			);
			tui.start();
			await terminal.waitForRender();
			terminal.sendInput("\x1b[<0;1;1M");
			terminal.sendInput("\x1b[<32;4;2M");
			terminal.sendInput("\x1b[<0;4;2m");
			await terminal.waitForRender();
			assert.deepEqual(copied, ["alpha\n       beta"]);
		} finally {
			tui.stop();
		}
	});
});
describe("TuiAltScreen logical selection ranges and composition (X081)", () => {
	it("abandons an in-flight link on focus-out and opens it on a fresh click", async () => {
		const terminal = new VirtualTerminal(30, 4);
		const opened: string[] = [];
		const tui = new TuiAltScreen(terminal, false, undefined, {
			openUrl: url => {
				opened.push(url);
			},
		});
		try {
			tui.setLayoutRoot(new ScrollView(new Text(hyperlink("link", "https://focus.example/"), 0, 0), {
				primary: true,
				selectionCopy: "logical",
			}));
			tui.start();
			await terminal.waitForRender();
			terminal.sendInput("\x1b[<0;2;1M");
			terminal.sendInput("\x1b[O");
			terminal.sendInput("\x1b[<0;2;1m");
			await terminal.waitForRender();
			assert.deepEqual(opened, []);
			await new Promise(resolve => setTimeout(resolve, 650)); // Reason: leave the double-click window before the fresh click.
			terminal.sendInput("\x1b[<0;2;1M");
			terminal.sendInput("\x1b[<0;2;1m");
			await terminal.waitForRender();
			assert.deepEqual(opened, ["https://focus.example/"]);
		} finally {
			tui.stop();
		}
	});

	it("keeps the proven carry before a real blank row", async () => {
		const terminal = new VirtualTerminal(12, 6);
		const copied: string[] = [];
		const tui = new TuiAltScreen(terminal, false, undefined, {
			copySelection: async text => {
				copied.push(text);
				return true;
			},
		});
		try {
			tui.setLayoutRoot(new ScrollView(new Text("abcdefghijk  \n\nxyz", 0, 0), { primary: true, selectionCopy: "logical" }));
			tui.start();
			await terminal.waitForRender();
			terminal.sendInput("\x1b[<0;1;1M");
			terminal.sendInput("\x1b[<32;3;3M");
			terminal.sendInput("\x1b[<0;3;3m");
			await terminal.waitForRender();
			assert.deepEqual(copied, ["abcdefghijk  \n\nxyz"]);
		} finally {
			tui.stop();
		}
	});

	it("copies a three-fragment long token without moving its Unicode gap", async () => {
		const terminal = new VirtualTerminal(5, 6);
		const copied: string[] = [];
		const tui = new TuiAltScreen(terminal, false, undefined, {
			copySelection: async text => {
				copied.push(text);
				return true;
			},
		});
		try {
			tui.setLayoutRoot(new ScrollView(new Text("abcd\u00a0efghijkl", 0, 0), { primary: true, selectionCopy: "logical" }));
			tui.start();
			await terminal.waitForRender();
			terminal.sendInput("\x1b[<0;1;1M");
			terminal.sendInput("\x1b[<32;5;3M");
			terminal.sendInput("\x1b[<0;5;3m");
			await terminal.waitForRender();
			assert.deepEqual(copied, ["abcd\u00a0efghijkl"]);
		} finally {
			tui.stop();
		}
	});

	it("carries a Markdown code trailing gap across its line wrapper", async () => {
		const terminal = new VirtualTerminal(14, 8);
		const copied: string[] = [];
		const tui = new TuiAltScreen(terminal, false, undefined, {
			copySelection: async text => {
				copied.push(text);
				return true;
			},
		});
		try {
			const { defaultMarkdownTheme } = await import("./test-themes.ts");
			const { Markdown } = await import("../src/components/markdown.ts");
			tui.setLayoutRoot(new ScrollView(new Markdown("```text\nabcdefghijk  \nxyz\n```", 0, 0, defaultMarkdownTheme), {
				primary: true,
				selectionCopy: "logical",
			}));
			tui.start();
			await terminal.waitForRender();
			terminal.sendInput("\x1b[<0;1;1M");
			terminal.sendInput("\x1b[<32;12;3M");
			terminal.sendInput("\x1b[<0;12;3m");
			await terminal.waitForRender();
			assert.ok(copied[0]?.includes("abcdefghijk  \nxyz"), JSON.stringify(copied));
		} finally {
			tui.stop();
		}
	});

	it("preserves a real leading blank row when the selection starts there", async () => {
		const terminal = new VirtualTerminal(12, 6);
		const copied: string[] = [];
		const tui = new TuiAltScreen(terminal, false, undefined, {
			copySelection: async text => {
				copied.push(text);
				return true;
			},
		});
		try {
			tui.setLayoutRoot(new ScrollView(new Text("alpha\n\nbeta", 0, 0), { primary: true, selectionCopy: "logical" }));
			tui.start();
			await terminal.waitForRender();
			terminal.sendInput("\x1b[<0;1;2M");
			terminal.sendInput("\x1b[<32;5;3M");
			terminal.sendInput("\x1b[<0;5;3m");
			await terminal.waitForRender();
			assert.deepEqual(copied, ["\nbeta"]);
		} finally {
			tui.stop();
		}
	});

	it("does not turn an excluded prefix-only row into an extra hard line", async () => {
		const terminal = new VirtualTerminal(20, 6);
		const copied: string[] = [];
		const sourceRows = [
			{ kind: "content" as const, spans: [{ startCol: 0, endCol: 5 }], joinBefore: undefined, owner: {}, row: 0 },
			{ kind: "content" as const, spans: [], joinBefore: undefined, owner: {}, row: 1 },
			{ kind: "content" as const, spans: [{ startCol: 0, endCol: 4 }], joinBefore: undefined, owner: {}, row: 2 },
		];
		const tui = new TuiAltScreen(terminal, false, undefined, {
			copySelection: async text => {
				copied.push(text);
				return true;
			},
		});
		try {
			tui.setLayoutRoot(new ScrollView(new Text("alpha\n  \nbeta", 0, 0, undefined, sourceRows), {
				primary: true,
				selectionCopy: "logical",
			}));
			tui.start();
			await terminal.waitForRender();
			terminal.sendInput("\x1b[<0;1;1M");
			terminal.sendInput("\x1b[<32;10;3M");
			terminal.sendInput("\x1b[<0;10;3m");
			await terminal.waitForRender();
			assert.deepEqual(copied, ["alpha\nbeta"]);
		} finally {
			tui.stop();
		}
	});

	it("does not annex new rows when scroll and content change during a held gesture", async () => {
		const terminal = new VirtualTerminal(16, 6);
		const copied: string[] = [];
		const text = new Text("line1\nline2\nline3\nline4\nline5\nline6\nline7", 0, 0);
		const view = new ScrollView(text, { primary: true, selectionCopy: "logical" });
		const tui = new TuiAltScreen(terminal, false, undefined, {
			copyOnSelect: false,
			copySelection: async value => {
				copied.push(value);
				return true;
			},
		});
		try {
			tui.setLayoutRoot(view);
			tui.start();
			await terminal.waitForRender();
			terminal.sendInput("\x1b[<0;1;1M");
			terminal.sendInput("\x1b[<32;6;2M");
			view.scrollBy(3);
			text.setText("line1\nline2\nline3\nline4\nline5\nline6\nline7\nline8");
			await terminal.waitForRender();
			view.scrollToEnd();
			await terminal.waitForRender();
			const newRow = terminal.getViewport().findIndex(line => line.includes("line8")) + 1;
			assert.ok(newRow > 0, terminal.getViewport().join("\n"));
			terminal.sendInput(`\x1b[<32;6;${newRow}M`);
			terminal.sendInput(`\x1b[<0;6;${newRow}m`);
			await tui.copyActiveSelectionToClipboard();
			const afterGesture = [...copied];
			terminal.sendInput(`\x1b[<0;1;${newRow}M`);
			terminal.sendInput(`\x1b[<32;6;${newRow}M`);
			terminal.sendInput(`\x1b[<0;6;${newRow}m`);
			await tui.copyActiveSelectionToClipboard();
			assert.ok(!afterGesture.some(text => text.includes("line8")), "the held gesture cannot annex the new row");
			assert.ok(copied.some(text => text === "line8"), JSON.stringify(copied));
		} finally {
			tui.stop();
		}
	});

	it("reads the committed frame while a live scroll is not painted yet", async () => {
		const terminal = new VirtualTerminal(16, 6);
		const copied: string[] = [];
		const text = new Text("line1\nline2\nline3\nline4\nline5\nline6\nline7", 0, 0);
		const view = new ScrollView(text, { primary: true, selectionCopy: "logical" });
		const tui = new TuiAltScreen(terminal, false, undefined, {
			copyOnSelect: false,
			copySelection: async value => {
				copied.push(value);
				return true;
			},
		});
		try {
			tui.setLayoutRoot(view);
			tui.start();
			await terminal.waitForRender();
			terminal.sendInput("\x1b[<0;1;1M");
			terminal.sendInput("\x1b[<32;6;2M");
			terminal.sendInput("\x1b[<0;6;2m");
			await terminal.waitForRender();
			view.scrollBy(5);
			await tui.copyActiveSelectionToClipboard();
			assert.deepEqual(copied, ["line1\nline2"]);
			await terminal.waitForRender();
			await tui.copyActiveSelectionToClipboard();
			assert.deepEqual(copied, ["line1\nline2", "line1\nline2"]);
		} finally {
			tui.stop();
		}
	});

	it("copies selected whitespace-only cells without turning them into a blank row", async () => {
		const terminal = new VirtualTerminal(12, 6);
		const copied: string[] = [];
		const tui = new TuiAltScreen(terminal, false, undefined, {
			copySelection: async text => {
				copied.push(text);
				return true;
			},
		});
		try {
			tui.setLayoutRoot(new ScrollView(new Text("alpha\n   \nbeta", 0, 0), { primary: true, selectionCopy: "logical" }));
			tui.start();
			await terminal.waitForRender();
			terminal.sendInput("\x1b[<0;1;2M");
			terminal.sendInput("\x1b[<32;3;2M");
			terminal.sendInput("\x1b[<0;3;2m");
			await terminal.waitForRender();
			assert.deepEqual(copied, ["   "]);
		} finally {
			tui.stop();
		}
	});

	it("restores trailing copyable whitespace across a hard newline", async () => {
		const terminal = new VirtualTerminal(12, 6);
		const copied: string[] = [];
		const tui = new TuiAltScreen(terminal, false, undefined, {
			copySelection: async text => {
				copied.push(text);
				return true;
			},
		});
		try {
			tui.setLayoutRoot(new ScrollView(new Text("abcdefghijk  \nxyz", 0, 0), { primary: true, selectionCopy: "logical" }));
			tui.start();
			await terminal.waitForRender();
			terminal.sendInput("\x1b[<0;1;1M");
			terminal.sendInput("\x1b[<32;12;2M");
			terminal.sendInput("\x1b[<0;12;2m");
			await terminal.waitForRender();
			assert.deepEqual(copied, ["abcdefghijk  \nxyz"]);
		} finally {
			tui.stop();
		}
	});

	it("does not activate a link that moved to a different cell after the press", async () => {
		const terminal = new VirtualTerminal(30, 4);
		const opened: string[] = [];
		const text = new Text(`${hyperlink("ab", "https://moved.example/")} cd`, 0, 0);
		const tui = new TuiAltScreen(terminal, false, undefined, {
			openUrl: url => {
				opened.push(url);
			},
		});
		try {
			tui.setLayoutRoot(new ScrollView(text, { primary: true, selectionCopy: "logical" }));
			tui.start();
			await terminal.waitForRender();
			terminal.sendInput("\x1b[<0;1;1M");
			text.setText(`ab ${hyperlink("cd", "https://moved.example/")}`);
			tui.requestRender();
			await terminal.waitForRender();
			terminal.sendInput("\x1b[<0;1;1m");
			await terminal.waitForRender();
			assert.deepEqual(opened, []);
			await new Promise(resolve => setTimeout(resolve, 650)); // Reason: leave the double-click window before the fresh click.
			terminal.sendInput("\x1b[<0;4;1M");
			terminal.sendInput("\x1b[<0;4;1m");
			await terminal.waitForRender();
			assert.deepEqual(opened, ["https://moved.example/"]);
		} finally {
			tui.stop();
		}
	});

	it("refuses a same-cell link whose destination changed after the press", async () => {
		const terminal = new VirtualTerminal(30, 4);
		const opened: string[] = [];
		const text = new Text(hyperlink("link", "https://a.example/"), 0, 0);
		const tui = new TuiAltScreen(terminal, false, undefined, {
			openUrl: url => {
				opened.push(url);
			},
		});
		try {
			tui.setLayoutRoot(new ScrollView(text, { primary: true, selectionCopy: "logical" }));
			tui.start();
			await terminal.waitForRender();
			terminal.sendInput("\x1b[<0;2;1M");
			text.setText(hyperlink("link", "https://b.example/"));
			tui.requestRender();
			await terminal.waitForRender();
			terminal.sendInput("\x1b[<0;2;1m");
			await terminal.waitForRender();
			assert.deepEqual(opened, []);
			await new Promise(resolve => setTimeout(resolve, 650)); // Reason: leave the double-click window before the fresh click.
			terminal.sendInput("\x1b[<0;2;1M");
			terminal.sendInput("\x1b[<0;2;1m");
			await terminal.waitForRender();
			assert.deepEqual(opened, ["https://b.example/"]);
		} finally {
			tui.stop();
		}
	});

	it("copies an opted-in double-click word and triple-click physical line", async () => {
		const terminal = new VirtualTerminal(20, 6);
		const copied: string[] = [];
		const tui = new TuiAltScreen(terminal, false, undefined, {
			copySelection: async text => {
				copied.push(text);
				return true;
			},
		});
		try {
			tui.setLayoutRoot(new ScrollView(new Text("alpha beta gamma", 0, 0), { primary: true, selectionCopy: "logical" }));
			tui.start();
			await terminal.waitForRender();
			const click = () => {
				terminal.sendInput("\x1b[<0;7;1M");
				terminal.sendInput("\x1b[<0;7;1m");
			};
			click();
			await terminal.waitForRender();
			click();
			await terminal.waitForRender();
			assert.deepEqual(copied, ["beta"]);
			click();
			await terminal.waitForRender();
			assert.deepEqual(copied, ["beta", "alpha beta gamma"]);
		} finally {
			tui.stop();
		}
	});

	it("stays silent with copyOnSelect off and copies the logical payload explicitly", async () => {
		const terminal = new VirtualTerminal(20, 6);
		const copied: string[] = [];
		const tui = new TuiAltScreen(terminal, false, undefined, {
			copyOnSelect: false,
			copySelection: async text => {
				copied.push(text);
				return true;
			},
		});
		try {
			tui.setLayoutRoot(new ScrollView(new Text("alpha beta", 0, 0), { primary: true, selectionCopy: "logical" }));
			tui.start();
			await terminal.waitForRender();
			terminal.sendInput("\x1b[<0;1;1M");
			terminal.sendInput("\x1b[<32;12;1M");
			terminal.sendInput("\x1b[<0;12;1m");
			await terminal.waitForRender();
			assert.deepEqual(copied, []);
			assert.equal(tui.hasActiveSelection(), true);
			await tui.copyActiveSelectionToClipboard();
			assert.deepEqual(copied, ["alpha beta"]);
		} finally {
			tui.stop();
		}
	});

	it("copies a composed Markdown answer with nested wrap, quote, fenced code and table", async () => {
		const source = [
			"Intro paragraph that wraps across the narrow transcript width and keeps its words.",
			"",
			"- first item that wraps onto a second display row",
			"  - nested child",
			"",
			"> quoted text that also wraps across the narrow width",
			"",
			"```python",
			"def f():",
			"    return 1",
			"```",
			"",
			"| a | b |",
			"| - | - |",
			"| 1 | 2 |",
		].join("\n");
		const terminal = new VirtualTerminal(40, 40);
		const copied: string[] = [];
		const tui = new TuiAltScreen(terminal, false, undefined, {
			copySelection: async text => {
				copied.push(text);
				return true;
			},
		});
		try {
			const { defaultMarkdownTheme } = await import("./test-themes.ts");
			const { Markdown } = await import("../src/components/markdown.ts");
			tui.setLayoutRoot(new ScrollView(new Markdown(source, 0, 0, defaultMarkdownTheme), {
				primary: true,
				selectionCopy: "logical",
			}));
			tui.start();
			await terminal.waitForRender();
			const viewport = terminal.getViewport();
			let last = viewport.length - 1;
			while (last > 0 && viewport[last]!.trim() === "") last--;
			terminal.sendInput("\x1b[<0;1;1M");
			terminal.sendInput(`\x1b[<32;40;${last + 1}M`);
			terminal.sendInput(`\x1b[<0;40;${last + 1}m`);
			await terminal.waitForRender();
			assert.equal(copied.length, 1, viewport.join("\n"));
			const text = copied[0]!;
			assert.ok(text.includes("Intro paragraph that wraps across the narrow transcript width and keeps its words."));
			assert.ok(text.includes("first item that wraps onto a second display row"), text);
			assert.match(text, /^ {4}[-•] nested child$/mu);
			assert.ok(text.includes("quoted text that also wraps across the narrow width"), text);
			assert.ok(!text.includes("│ quoted"), text);
			assert.ok(!text.includes("```"), text);
			assert.ok(text.includes("def f():\n    return 1"), text);
			assert.ok(text.includes("┌") && text.includes("│ 1 │ 2 │"), text);
		} finally {
			tui.stop();
		}
	});

	it("keeps a logical selection valid across pure scroll and appends outside it", async () => {
		const terminal = new VirtualTerminal(14, 4);
		const copied: string[] = [];
		const text = new Text("line1\nline2\nline3\nline4\nline5\nline6\nline7", 0, 0);
		const tui = new TuiAltScreen(terminal, false, undefined, {
			copyOnSelect: false,
			copySelection: async value => {
				copied.push(value);
				return true;
			},
		});
		try {
			tui.setLayoutRoot(new ScrollView(text, { primary: true, selectionCopy: "logical" }));
			tui.start();
			await terminal.waitForRender();
			terminal.sendInput("\x1b[<0;1;1M");
			terminal.sendInput("\x1b[<32;6;2M");
			terminal.sendInput("\x1b[<0;6;2m");
			await terminal.waitForRender();
			terminal.sendInput("\x1b[<65;1;1M");
			await terminal.waitForRender();
			await tui.copyActiveSelectionToClipboard();
			assert.deepEqual(copied, ["line1\nline2"]);
			text.setText("line1\nline2\nline3\nline4\nline5\nline6\nline7\nline8");
			tui.requestRender();
			await terminal.waitForRender();
			await tui.copyActiveSelectionToClipboard();
			assert.deepEqual(copied, ["line1\nline2", "line1\nline2"]);
		} finally {
			tui.stop();
		}
	});

	it("keeps a non-opt-in ScrollView physical while the opted-in transcript copies logical text", async () => {
		const legacyTerminal = new VirtualTerminal(12, 6);
		const legacyCopied: string[] = [];
		const legacy = new TuiAltScreen(legacyTerminal, false, undefined, {
			copySelection: async text => {
				legacyCopied.push(text);
				return true;
			},
		});
		const logicalTerminal = new VirtualTerminal(12, 6);
		const logicalCopied: string[] = [];
		const logical = new TuiAltScreen(logicalTerminal, false, undefined, {
			copySelection: async text => {
				logicalCopied.push(text);
				return true;
			},
		});
		try {
			legacy.setLayoutRoot(new ScrollView(new Text("alpha beta gamma", 0, 0)));
			logical.setLayoutRoot(new ScrollView(new Text("alpha beta gamma", 0, 0), { selectionCopy: "logical" }));
			legacy.start();
			logical.start();
			await legacyTerminal.waitForRender();
			await logicalTerminal.waitForRender();
			for (const terminal of [legacyTerminal, logicalTerminal]) {
				terminal.sendInput("\x1b[<0;1;1M");
				terminal.sendInput("\x1b[<32;10;2M");
				terminal.sendInput("\x1b[<0;10;2m");
				await terminal.waitForRender();
			}
			assert.deepEqual(legacyCopied, ["alpha beta\ngamma"]);
			assert.deepEqual(logicalCopied, ["alpha beta gamma"]);
		} finally {
			legacy.stop();
			logical.stop();
		}
	});

	it("does not copy a blockquote border that is nested inside a list item", async () => {
		const terminal = new VirtualTerminal(30, 6);
		const copied: string[] = [];
		const tui = new TuiAltScreen(terminal, false, undefined, {
			copySelection: async text => {
				copied.push(text);
				return true;
			},
		});
		try {
			const { defaultMarkdownTheme } = await import("./test-themes.ts");
			const { Markdown } = await import("../src/components/markdown.ts");
			tui.setLayoutRoot(new ScrollView(new Markdown("- > quoted text here", 0, 0, defaultMarkdownTheme), {
				primary: true,
				selectionCopy: "logical",
			}));
			tui.start();
			await terminal.waitForRender();
			terminal.sendInput("\x1b[<0;1;1M");
			terminal.sendInput("\x1b[<32;24;1M");
			terminal.sendInput("\x1b[<0;24;1m");
			await terminal.waitForRender();
			assert.deepEqual(copied, ["- quoted text here"]);
		} finally {
			tui.stop();
		}
	});

	it("keeps an opt-in known row logical and an unmarked component row legacy without joining them", async () => {
		class RawRows implements Component {
			invalidate(): void {}
			render(): string[] {
				return ["raw one", "raw two"];
			}
		}
		const terminal = new VirtualTerminal(20, 6);
		const copied: string[] = [];
		const root = new Container();
		root.addChild(new Text("known  text", 0, 0));
		root.addChild(new RawRows());
		const tui = new TuiAltScreen(terminal, false, undefined, {
			copySelection: async value => {
				copied.push(value);
				return true;
			},
		});
		try {
			tui.setLayoutRoot(new ScrollView(root, { primary: true, selectionCopy: "logical" }));
			tui.start();
			await terminal.waitForRender();
			terminal.sendInput("\x1b[<0;1;1M");
			terminal.sendInput("\x1b[<32;10;3M");
			terminal.sendInput("\x1b[<0;10;3m");
			await terminal.waitForRender();
			assert.deepEqual(copied, ["known  text\nraw one\nraw two"]);
		} finally {
			tui.stop();
		}
	});

	it("copies logical text through nested plain containers after view-only scroll reuse, and re-owns repeated children", async () => {
		const terminal = new VirtualTerminal(12, 6);
		const copied: string[] = [];
		const paragraph = new Text("abcdefghijk  xyz", 0, 0);
		const inner = new Container();
		inner.addChild(paragraph);
		const outer = new Container();
		outer.addChild(new Text(Array.from({ length: 8 }, (_, index) => `header ${index}`).join("\n"), 0, 0));
		outer.addChild(inner);
		const view = new ScrollView(outer, { primary: true, selectionCopy: "logical" });
		const tui = new TuiAltScreen(terminal, false, undefined, {
			copySelection: async value => {
				copied.push(value);
				return true;
			},
		});
		try {
			tui.setLayoutRoot(view);
			tui.start();
			await terminal.waitForRender();
			view.scrollToEnd();
			await terminal.waitForRender();
			const rows = terminal.getViewport();
			const startRow = rows.findIndex(line => line.includes("abcdefghijk")) + 1;
			const endRow = rows.findIndex(line => line.includes("xyz")) + 1;
			assert.ok(startRow > 0 && endRow >= startRow, rows.join("\n"));
			terminal.sendInput(`\x1b[<0;1;${startRow}M`);
			terminal.sendInput(`\x1b[<32;4;${endRow}M`);
			terminal.sendInput(`\x1b[<0;4;${endRow}m`);
			await terminal.waitForRender();
			assert.deepEqual(copied, ["abcdefghijk  xyz"]);
		} finally {
			tui.stop();
		}

		const repeated = new Text("dup", 0, 0);
		const innerOwner = new Container();
		innerOwner.addChild(repeated);
		innerOwner.addChild(repeated);
		const root = new Container();
		root.addChild(innerOwner);
		const lines = root.render(20);
		const metadata = getSelectionRowMetadata(lines);
		assert.ok(metadata !== undefined);
		assert.strictEqual(metadata.length, 2);
		assert.strictEqual(metadata[0]!.owner, repeated);
		assert.strictEqual(metadata[0]!.row, 0);
		assert.strictEqual(metadata[1]!.owner, innerOwner);
		assert.strictEqual(metadata[1]!.row, 1);
		assert.strictEqual(metadata[0]!.joinBefore, undefined);
		assert.strictEqual(metadata[1]!.joinBefore, undefined);
	});
});
