import assert from "node:assert";
import { describe, it } from "node:test";
import { visibleWidth, wrapTextWithAnsi } from "../src/utils.ts";

describe("wrapTextWithAnsi", () => {
	describe("underline styling", () => {
		it("should not apply underline style before the styled text", () => {
			const underlineOn = "\x1b[4m";
			const underlineOff = "\x1b[24m";
			const url = "https://example.com/very/long/path/that/will/wrap";
			const text = `read this thread ${underlineOn}${url}${underlineOff}`;

			const wrapped = wrapTextWithAnsi(text, 40);

			// First line should NOT contain underline code - it's just "read this thread"
			assert.strictEqual(wrapped[0], "read this thread");

			// Second line should start with underline, have URL content
			assert.strictEqual(wrapped[1].startsWith(underlineOn), true);
			assert.ok(wrapped[1].includes("https://"));
		});

		it("should not have whitespace before underline reset code", () => {
			const underlineOn = "\x1b[4m";
			const underlineOff = "\x1b[24m";
			const textWithUnderlinedTrailingSpace = `${underlineOn}underlined text here ${underlineOff}more`;

			const wrapped = wrapTextWithAnsi(textWithUnderlinedTrailingSpace, 18);

			assert.ok(!wrapped[0].includes(` ${underlineOff}`));
		});

		it("should not bleed underline to padding - each line should end with reset for underline only", () => {
			const underlineOn = "\x1b[4m";
			const underlineOff = "\x1b[24m";
			const url = "https://example.com/very/long/path/that/will/definitely/wrap";
			const text = `prefix ${underlineOn}${url}${underlineOff} suffix`;

			const wrapped = wrapTextWithAnsi(text, 30);

			// Middle lines (with underlined content) should end with underline-off, not full reset
			// Line 1 and 2 contain underlined URL parts
			for (let i = 1; i < wrapped.length - 1; i++) {
				const line = wrapped[i];
				if (line.includes(underlineOn)) {
					// Should end with underline off, NOT full reset
					assert.strictEqual(line.endsWith(underlineOff), true);
					assert.strictEqual(line.endsWith("\x1b[0m"), false);
				}
			}
		});
	});

	// #10925
	describe("styled words at the wrap boundary", () => {
		it("keeps the closing code on the wrapped line and drops the following space", () => {
			assert.deepStrictEqual(wrapTextWithAnsi("aaaa \x1b[1mbold\x1b[22m next word", 9), [
				"aaaa \x1b[1mbold\x1b[22m",
				"next word",
			]);
		});

		it("does not re-open a style closed by the dropped space", () => {
			assert.deepStrictEqual(wrapTextWithAnsi("aaaa \x1b[31mred\x1b[39m  next", 8), [
				"aaaa \x1b[31mred\x1b[39m",
				"next",
			]);
		});

		it("does not exceed width for styled whitespace wider than the line", () => {
			for (const text of [
				`\x1b[41m${" ".repeat(20)}\x1b[0m`,
				`ab\x1b[41m${" ".repeat(20)}\x1b[49mcd`,
				`\x1b[33m${" ".repeat(20)}x\x1b[39m`,
			]) {
				for (const line of wrapTextWithAnsi(text, 10)) {
					assert.ok(visibleWidth(line) <= 10, JSON.stringify(line));
				}
			}
		});

		it("trims trailing spaces before the line-end reset when a long word follows", () => {
			assert.deepStrictEqual(wrapTextWithAnsi("aaa\x1b[9m    abcdefghij\x1b[29m", 9), [
				"aaa\x1b[9m\x1b[29m",
				"\x1b[9mabcdefghi\x1b[29m",
				"\x1b[9mj\x1b[29m",
			]);
		});

		it("resets strikethrough at line end and restores it on the next line", () => {
			assert.deepStrictEqual(wrapTextWithAnsi("aaaa \x1b[9mstrike me\x1b[29m next", 12), [
				"aaaa \x1b[9mstrike\x1b[29m",
				"\x1b[9mme\x1b[29m next",
			]);
		});

		it("preserves background when resetting strikethrough at line end", () => {
			assert.deepStrictEqual(wrapTextWithAnsi("\x1b[41;9mstrike me\x1b[0m", 6), [
				"\x1b[41;9mstrike\x1b[29m",
				"\x1b[9;41mme\x1b[0m",
			]);
		});
	});

	describe("background color preservation", () => {
		it("should preserve background color across wrapped lines without full reset", () => {
			const bgBlue = "\x1b[44m";
			const reset = "\x1b[0m";
			const text = `${bgBlue}hello world this is blue background text${reset}`;

			const wrapped = wrapTextWithAnsi(text, 15);

			// Each line should have background color
			for (const line of wrapped) {
				assert.ok(line.includes(bgBlue));
			}

			// Middle lines should NOT end with full reset (kills background for padding)
			for (let i = 0; i < wrapped.length - 1; i++) {
				assert.strictEqual(wrapped[i].endsWith("\x1b[0m"), false);
			}
		});

		it("should reset underline but preserve background when wrapping underlined text inside background", () => {
			const underlineOn = "\x1b[4m";
			const underlineOff = "\x1b[24m";
			const reset = "\x1b[0m";

			const text = `\x1b[41mprefix ${underlineOn}UNDERLINED_CONTENT_THAT_WRAPS${underlineOff} suffix${reset}`;

			const wrapped = wrapTextWithAnsi(text, 20);

			// All lines should have background color 41 (either as \x1b[41m or combined like \x1b[4;41m)
			for (const line of wrapped) {
				const hasBgColor = line.includes("[41m") || line.includes(";41m") || line.includes("[41;");
				assert.ok(hasBgColor);
			}

			// Lines with underlined content should use underline-off at end, not full reset
			for (let i = 0; i < wrapped.length - 1; i++) {
				const line = wrapped[i];
				// If this line has underline on, it should end with underline off (not full reset)
				if (
					(line.includes("[4m") || line.includes("[4;") || line.includes(";4m")) &&
					!line.includes(underlineOff)
				) {
					assert.strictEqual(line.endsWith(underlineOff), true);
					assert.strictEqual(line.endsWith("\x1b[0m"), false);
				}
			}
		});
	});

	describe("basic wrapping", () => {
		it("should handle LF, CRLF, and CR line endings", () => {
			assert.deepStrictEqual(wrapTextWithAnsi("first\nsecond\r\nthird\rfourth", 80), [
				"first",
				"second",
				"third",
				"fourth",
			]);
		});

		it("should preserve ANSI state across CRLF and CR line endings", () => {
			const red = "\x1b[31m";
			const reset = "\x1b[0m";

			assert.deepStrictEqual(wrapTextWithAnsi(`${red}first\r\nsecond\rthird${reset}`, 80), [
				`${red}first`,
				`${red}second`,
				`${red}third${reset}`,
			]);
		});

		it("should wrap plain text correctly", () => {
			const text = "hello world this is a test";
			const wrapped = wrapTextWithAnsi(text, 10);

			assert.ok(wrapped.length > 1);
			for (const line of wrapped) {
				assert.ok(visibleWidth(line) <= 10);
			}
		});

		it("should break CJK runs at grapheme boundaries after Latin text", () => {
			const text = "This is an example 中文汉字测试段落内容中文汉字测试段落内容.";
			const wrapped = wrapTextWithAnsi(text, 40);

			assert.deepStrictEqual(wrapped, ["This is an example 中文汉字测试段落内容", "中文汉字测试段落内容."]);
			for (const line of wrapped) {
				assert.ok(visibleWidth(line) <= 40);
			}
		});

		it("should preserve color codes when wrapping CJK runs", () => {
			const red = "\x1b[31m";
			const reset = "\x1b[0m";
			const text = `${red}This is an example 中文汉字测试段落内容中文汉字测试段落内容.${reset}`;
			const wrapped = wrapTextWithAnsi(text, 40);

			assert.strictEqual(wrapped.length, 2);
			// The pushed line closes the open foreground at its end; the final
			// line carries the source's own full reset. (dsh-pi-tui divergence X021.)
			assert.strictEqual(wrapped[0], `${red}This is an example 中文汉字测试段落内容\x1b[39m`);
			assert.strictEqual(wrapped[1], `${red}中文汉字测试段落内容.${reset}`);
			for (const line of wrapped) {
				assert.ok(visibleWidth(line) <= 40);
			}
		});

		it("should ignore OSC 133 semantic markers in visible width", () => {
			const text = "\x1b]133;A\x07hello\x1b]133;B\x07";
			assert.strictEqual(visibleWidth(text), 5);
		});

		it("should ignore OSC sequences terminated with ST in visible width", () => {
			const text = "\x1b]133;A\x1b\\hello\x1b]133;B\x1b\\";
			assert.strictEqual(visibleWidth(text), 5);
		});

		it("should treat isolated regional indicators as width 2", () => {
			assert.strictEqual(visibleWidth("🇨"), 2);
			assert.strictEqual(visibleWidth("🇨🇳"), 2);
		});

		it("should truncate trailing whitespace that exceeds width", () => {
			const twoSpacesWrappedToWidth1 = wrapTextWithAnsi("  ", 1);
			assert.ok(visibleWidth(twoSpacesWrappedToWidth1[0]) <= 1);
		});

		it("should preserve color codes across wraps", () => {
			const red = "\x1b[31m";
			const reset = "\x1b[0m";
			const text = `${red}hello world this is red${reset}`;

			const wrapped = wrapTextWithAnsi(text, 10);

			// Each continuation line should start with red code
			for (let i = 1; i < wrapped.length; i++) {
				assert.strictEqual(wrapped[i].startsWith(red), true);
			}

			// Middle lines should not end with full reset
			for (let i = 0; i < wrapped.length - 1; i++) {
				assert.strictEqual(wrapped[i].endsWith("\x1b[0m"), false);
			}
		});

		it("should close foreground color at the end of every wrapped line", () => {
			// A long unbroken colored run (no trailing reset in the source).
			const fgBlue = "\x1b[34m";
			const text = `${fgBlue}${"a".repeat(35)}`;

			const wrapped = wrapTextWithAnsi(text, 10);

			assert.ok(wrapped.length > 1);
			for (const line of wrapped) {
				// Every emitted line is foreground-balanced: the open color is
				// closed before the line ends, so content appended after the
				// wrap (cell padding, table borders) cannot inherit it.
				// (dsh-pi-tui divergence X021.)
				assert.strictEqual(
					line.endsWith("\x1b[39m"),
					true,
					`Line not foreground-closed: ${JSON.stringify(line)}`,
				);
				// A full reset would be acceptable for fg-only text, but the
				// point of this assertion is the targeted fg close.
				assert.strictEqual(line.endsWith("\x1b[0m"), false);
			}
			// Continuation lines re-open the color at their start.
			for (let i = 1; i < wrapped.length; i++) {
				assert.strictEqual(wrapped[i].startsWith(fgBlue), true);
			}
		});

		it("should close foreground at line end while preserving background", () => {
			const bgRed = "\x1b[41m";
			const fgWhite = "\x1b[97m";
			const text = `${bgRed}${fgWhite}${"x".repeat(35)}`;

			const wrapped = wrapTextWithAnsi(text, 10);

			assert.ok(wrapped.length > 1);
			for (const line of wrapped) {
				// Background stays open on every line (padding must keep it)...
				const hasBg = line.includes("[41m") || line.includes(";41m") || line.includes("[41;");
				assert.ok(hasBg, `Line lost background: ${JSON.stringify(line)}`);
				// ...but the foreground is closed before the line ends.
				assert.strictEqual(
					line.endsWith("\x1b[39m"),
					true,
					`Line not foreground-closed: ${JSON.stringify(line)}`,
				);
				// A full reset would also kill the background — never used here.
				assert.strictEqual(line.endsWith("\x1b[0m"), false);
			}
			// Continuation lines re-open the active state at their start
			// (combined into one SGR sequence by the tracker).
			for (let i = 1; i < wrapped.length; i++) {
				assert.ok(
					wrapped[i]!.startsWith("\x1b[97;41m") || wrapped[i]!.startsWith(`${bgRed}${fgWhite}`),
					`Continuation line does not re-open state: ${JSON.stringify(wrapped[i])}`,
				);
			}
		});
	});
});

describe("wrapTextWithAnsi with OSC 8 hyperlinks", () => {
	it("re-emits OSC 8 open at the start of continuation lines", () => {
		// A hyperlink whose text is long enough to wrap
		const url = "https://example.com";
		// OSC 8 open + text that is 10 visible chars + OSC 8 close
		const input = `\x1b]8;;${url}\x1b\\0123456789\x1b]8;;\x1b\\`;
		const lines = wrapTextWithAnsi(input, 6);

		// Every line that contains visible text from inside the hyperlink
		// should start with the OSC 8 open sequence (or be preceded by it).
		for (const line of lines) {
			// If the line has visible content it must begin with the OSC 8 re-open
			// OR it is the line where the close appeared with no following content.
			const stripped = line.replace(/\x1b\]8;;[^\x1b\x07]*\x1b\\/g, "").replace(/\x1b\[[0-9;]*m/g, "");
			if (stripped.trim().length > 0) {
				assert.ok(
					line.startsWith(`\x1b]8;;${url}\x1b\\`) || line.includes(`\x1b]8;;${url}\x1b\\`),
					`Line "${line}" has visible text but no OSC 8 re-open`,
				);
			}
		}
	});

	it("closes OSC 8 before each line break", () => {
		const url = "https://example.com";
		const input = `\x1b]8;;${url}\x1b\\0123456789\x1b]8;;\x1b\\`;
		const lines = wrapTextWithAnsi(input, 6);

		for (let i = 0; i < lines.length - 1; i++) {
			const line = lines[i];
			// Every non-final line that is inside a hyperlink should end with the close
			if (line.includes(`\x1b]8;;${url}\x1b\\`)) {
				assert.ok(
					line.endsWith("\x1b]8;;\x1b\\"),
					`Non-final line "${line}" is inside a hyperlink but does not close it`,
				);
			}
		}
	});

	it("preserves BEL terminators when wrapping OAuth-style hyperlinks", () => {
		const url = `https://example.com/oauth/${"a".repeat(32)}`;
		const input = `\x1b]8;;${url}\x07${url}\x1b]8;;\x07`;
		const lines = wrapTextWithAnsi(input, 20);

		assert.ok(lines.length > 1);
		for (const line of lines) {
			assert.ok(line.includes(`\x1b]8;;${url}\x07`), `Line "${line}" does not reopen the hyperlink with BEL`);
			assert.ok(!line.includes(`\x1b]8;;${url}\x1b\\`), `Line "${line}" reopens the hyperlink with ST`);
		}
		for (const line of lines.slice(0, -1)) {
			assert.ok(line.endsWith("\x1b]8;;\x07"), `Line "${line}" does not close the hyperlink with BEL`);
		}
	});

	it("does not emit OSC 8 sequences on lines that are outside the hyperlink", () => {
		const url = "https://example.com";
		const input = `before \x1b]8;;${url}\x1b\\link\x1b]8;;\x1b\\ after`;
		const lines = wrapTextWithAnsi(input, 80);

		// With width 80 everything fits on one line; there should be exactly one
		// OSC 8 open and one OSC 8 close.
		assert.strictEqual(lines.length, 1);
		const openCount = (lines[0].match(/\x1b\]8;;https:[^\x1b]+\x1b\\/g) ?? []).length;
		const closeCount = (lines[0].match(/\x1b\]8;;\x1b\\/g) ?? []).length;
		assert.strictEqual(openCount, 1);
		assert.strictEqual(closeCount, 1);
	});
});

describe("wrapTextWithAnsiWithSelection", () => {
	it("restores the exact dropped spaces of a soft wrap and keeps a hard newline distinct", async () => {
		const { wrapTextWithAnsiWithSelection } = await import("../src/utils.ts");
		const soft = wrapTextWithAnsiWithSelection("abcdefghijk  xyz", 12);
		assert.deepEqual(soft.lines, ["abcdefghijk", "xyz"]);
		assert.deepEqual(soft.selection.map(row => row.kind), ["content", "content"]);
		assert.deepEqual(soft.selection[0]!.spans, [{ startCol: 0, endCol: 11 }]);
		assert.equal(soft.selection[1]!.joinBefore, "  ");
		assert.deepEqual(soft.selection[1]!.spans, [{ startCol: 0, endCol: 3 }]);

		const hard = wrapTextWithAnsiWithSelection("abcdefghijk\nxyz", 12);
		assert.deepEqual(hard.lines, soft.lines);
		assert.equal(hard.selection[1]!.joinBefore, "\n");
	});

	it("keeps an empty join for a long URL split and keeps a real blank logical line", async () => {
		const { wrapTextWithAnsiWithSelection } = await import("../src/utils.ts");
		const url = wrapTextWithAnsiWithSelection("https://example.com/a/very/long/path", 10);
		assert.ok(url.lines.length > 1);
		for (const row of url.selection.slice(1)) {
			assert.equal(row.joinBefore, "");
		}

		const blank = wrapTextWithAnsiWithSelection("alpha\n\nbeta", 12);
		assert.deepEqual(blank.lines, ["alpha", "", "beta"]);
		assert.deepEqual(blank.selection.map(row => row.kind), ["content", "blank", "content"]);
		assert.equal(blank.selection[2]!.joinBefore, "\n");
	});

	it("restores the exact Unicode characters of a dropped whitespace run", async () => {
		const { wrapTextWithAnsiWithSelection } = await import("../src/utils.ts");
		const nbsp = wrapTextWithAnsiWithSelection("abcd\u00a0 ef", 5);
		assert.equal(nbsp.selection[1]!.joinBefore, "\u00a0 ");
		const em = wrapTextWithAnsiWithSelection("abcd\u2003ef", 5);
		assert.equal(em.selection[1]!.joinBefore, "\u2003");
	});

	it("drops a prefix cell from a soft-wrap join while keeping the copyable space", async () => {
		const { wrapTextWithAnsiWithSelection } = await import("../src/utils.ts");
		const inherited: import("../src/selection-row-metadata.ts").RowSelectionMeta = {
			kind: "content",
			spans: [{ startCol: 2, endCol: 12 }],
			joinBefore: undefined,
			owner: {},
			row: 0,
		};
		const wrapped = wrapTextWithAnsiWithSelection("[  alpha  beta", 4, [inherited]);
		assert.deepEqual(wrapped.lines, ["[", "alph", "a", "beta"]);
		assert.equal(wrapped.selection[1]!.joinBefore, " ");
		assert.equal(wrapped.selection[3]!.joinBefore, "  ");
	});

	it("carries copyable trailing whitespace across a hard newline", async () => {
		const { wrapTextWithAnsiWithSelection } = await import("../src/utils.ts");
		const wrapped = wrapTextWithAnsiWithSelection("abcdefghijk  \nxyz", 12);
		assert.deepEqual(wrapped.lines, ["abcdefghijk", "xyz"]);
		assert.deepEqual(wrapped.selection[0]!.spans, [{ startCol: 0, endCol: 11 }]);
		assert.equal(wrapped.selection[1]!.joinBefore, "  \n");
	});

	it("combines an initial carry with a prewrapped inherited boundary", async () => {
		const { wrapTextWithAnsiWithSelection } = await import("../src/utils.ts");
		const soft: import("../src/selection-row-metadata.ts").RowSelectionMeta = {
			kind: "content",
			spans: [{ startCol: 0, endCol: 2 }],
			joinBefore: " ",
			owner: {},
			row: 0,
		};
		const wrapped = wrapTextWithAnsiWithSelection("bc", 5, [soft], undefined, "  ");
		assert.equal(wrapped.selection[0]!.joinBefore, "   ");
		const hard = wrapTextWithAnsiWithSelection("bc", 5, undefined, "\n", "  ");
		assert.equal(hard.selection[0]!.joinBefore, "  \n");
	});

	it("preserves a real empty row's kind and boundary", async () => {
		const { wrapTextWithAnsiWithSelection } = await import("../src/utils.ts");
		const blank = wrapTextWithAnsiWithSelection("", 5, [{ kind: "blank", spans: [], joinBefore: "  \n", owner: {}, row: 0 }]);
		assert.equal(blank.selection[0]!.kind, "blank");
		assert.equal(blank.selection[0]!.joinBefore, "  \n");
		const layout = wrapTextWithAnsiWithSelection("", 5, [{ kind: "layout", spans: [], joinBefore: undefined, owner: {}, row: 0 }]);
		assert.equal(layout.selection[0]!.kind, "layout");
		assert.equal(layout.selection[0]!.joinBefore, undefined);
		const consumed = wrapTextWithAnsiWithSelection("", 5, undefined, "\n", "  ");
		assert.equal(consumed.selection[0]!.joinBefore, "  \n");
		assert.equal(consumed.carryJoin, "", "the consumed carry must not be returned again");
	});

	it("keeps a long-token gap between intermediate fragments", async () => {
		const { wrapTextWithAnsiWithSelection } = await import("../src/utils.ts");
		const wrapped = wrapTextWithAnsiWithSelection("abcd\u00a0efghijkl", 5);
		assert.deepEqual(wrapped.lines, ["abcd", "efghi", "jkl"]);
		assert.equal(wrapped.selection[1]!.joinBefore, "\u00a0");
		assert.equal(wrapped.selection[2]!.joinBefore, "");
		assert.equal(
			wrapped.selection.map((row, index) => `${index === 0 ? "" : row.joinBefore}${wrapped.lines[index]}`).join(""),
			"abcd\u00a0efghijkl",
		);
	});

	it("decides the final fragment join after the X021 reset", async () => {
		const { wrapTextWithAnsi, wrapTextWithAnsiWithSelection } = await import("../src/utils.ts");
		const source = "\x1b[4mabcde\u00a0";
		const plain = wrapTextWithAnsi(source, 5);
		const captured = wrapTextWithAnsiWithSelection(source, 5);
		assert.deepEqual(captured.lines, plain, "capture must not change the ANSI/paint rows");
		assert.equal(captured.selection[1]!.joinBefore, "");
	});

	it("keeps a whitespace-only logical row as copyable cells, not a blank", async () => {
		const { wrapTextWithAnsiWithSelection } = await import("../src/utils.ts");
		const wrapped = wrapTextWithAnsiWithSelection("alpha\n   \nbeta", 10);
		assert.deepEqual(wrapped.lines, ["alpha", "   ", "beta"]);
		assert.deepEqual(wrapped.selection[1]!.spans, [{ startCol: 0, endCol: 3 }]);
		assert.equal(wrapped.selection[1]!.kind, "content");
		assert.equal(wrapped.selection[1]!.joinBefore, "\n");
	});

	it("tracks an inherited copyable range without treating the prefix as content", async () => {
		const { wrapTextWithAnsiWithSelection } = await import("../src/utils.ts");
		const inherited: import("../src/selection-row-metadata.ts").RowSelectionMeta = {
			kind: "content",
			spans: [{ startCol: 2, endCol: 8 }],
			joinBefore: undefined,
			owner: {},
			row: 0,
		};
		const wrapped = wrapTextWithAnsiWithSelection(">  body text", 6, [inherited]);
		assert.ok(wrapped.lines.length >= 2);
		assert.deepEqual(wrapped.selection[0]!.spans, []);
		assert.deepEqual(wrapped.selection[1]!.spans, [{ startCol: 0, endCol: 4 }]);
		// The first painted row carried no copyable cell (only the inherited
		// prefix); the exact copyable space belongs before the first fragment
		// that actually carries a selected cell.
		assert.equal(wrapped.selection[1]!.joinBefore, " ");
	});

	it("keeps the logical newline and omitted indent when an ANSI-wrapped leading whitespace run is dropped", async () => {
		const { wrapTextWithAnsiWithSelection } = await import("../src/utils.ts");
		const wrapped = wrapTextWithAnsiWithSelection("\x1b[32mfoo\n       bar\x1b[39m", 6);
		assert.deepEqual(wrapped.lines, ["\x1b[32mfoo", "\x1b[32mbar\x1b[39m"]);
		assert.deepEqual(wrapped.selection.map(row => row.kind), ["content", "content"]);
		assert.equal(wrapped.selection[0]!.joinBefore, undefined);
		assert.equal(wrapped.selection[1]!.joinBefore, "\n       ");
	});

	it("does not turn a first-line overwide ANSI indent into joinBefore", async () => {
		const { wrapTextWithAnsiWithSelection } = await import("../src/utils.ts");
		const wrapped = wrapTextWithAnsiWithSelection("\x1b[32m       \x1b[0mworld", 6);
		assert.deepEqual(wrapped.lines, ["\x1b[32m\x1b[0mworld"]);
		assert.equal(wrapped.selection[0]!.joinBefore, undefined);
	});

	it("keeps the hard newline with a plain omitted continuation indent", async () => {
		const { wrapTextWithAnsiWithSelection } = await import("../src/utils.ts");
		const wrapped = wrapTextWithAnsiWithSelection("hello\n  world!", 6);
		assert.deepEqual(wrapped.lines, ["hello", "", "world!"]);
		assert.equal(wrapped.selection[2]!.joinBefore, "\n  ");
	});
});
