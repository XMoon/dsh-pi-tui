import {
	bindSelectionRowMetadata,
	type RowSelectionMeta,
	shiftSelectionRow,
} from "../selection-row-metadata.ts";
import type { Component } from "../tui.ts";
import {
	applyBackgroundToLine,
	flattenLines,
	visibleWidth,
	type WrapRowSelection,
	wrapTextWithAnsiWithSelection,
} from "../utils.ts";

/**
 * Text component - displays multi-line text with word wrapping
 */
export class Text implements Component {
	private text: string;
	private paddingX: number; // Left/right padding
	private paddingY: number; // Top/bottom padding
	private customBgFn?: (text: string) => string;
	/**
	 * Optional prewrapped input-row copy metadata, one entry per logical line of
	 * `text` (undefined means the whole input line is copyable content). Only a
	 * producer that already knows the physical-row provenance (the PTC card's
	 * prewrapped fragments) passes this. (dsh-pi-tui divergence X081.)
	 */
	private selectionSourceRows?: readonly (RowSelectionMeta | undefined)[];
	/** Immutable independently rendered input records. When present, each
	 * record is wrapped by its own ANSI tracker; only copy carry crosses the
	 * record boundary. This is for host provenance runs, not a public mode. */
	private renderedRecords?: readonly string[];

	// Cache for rendered output
	private cachedText?: string;
	private cachedWidth?: number;
	private cachedLines?: string[];

	constructor(
		text: string = "",
		paddingX: number = 1,
		paddingY: number = 1,
		customBgFn?: (text: string) => string,
		selectionSourceRows?: readonly (RowSelectionMeta | undefined)[],
		renderedRecords?: readonly string[],
	) {
		this.text = text;
		this.paddingX = paddingX;
		this.paddingY = paddingY;
		this.customBgFn = customBgFn;
		this.selectionSourceRows = selectionSourceRows;
		this.renderedRecords = renderedRecords;
	}

	setText(text: string): void {
		// Renderers often set the same text on every update; keep the wrapped lines then.
		if (text === this.text) return;
		this.text = text;
		// Supplied physical-row provenance belongs to the old text.
		this.selectionSourceRows = undefined;
		this.renderedRecords = undefined;
		this.cachedText = undefined;
		this.cachedWidth = undefined;
		this.cachedLines = undefined;
	}

	setCustomBgFn(customBgFn?: (text: string) => string): void {
		this.customBgFn = customBgFn;
		this.cachedText = undefined;
		this.cachedWidth = undefined;
		this.cachedLines = undefined;
	}

	setPaddingX(paddingX: number): void {
		this.paddingX = paddingX;
		this.invalidate();
	}

	invalidate(): void {
		this.cachedText = undefined;
		this.cachedWidth = undefined;
		this.cachedLines = undefined;
	}

	render(width: number): readonly string[] {
		// Check cache
		if (this.cachedLines && this.cachedText === this.text && this.cachedWidth === width) {
			return this.cachedLines;
		}

		// Don't render anything if there's no actual text
		if (this.renderedRecords === undefined && (!this.text || this.text.trim() === "")) {
			const result: string[] = [];
			this.cachedText = this.text;
			this.cachedWidth = width;
			this.cachedLines = result;
			return result;
		}

		// Replace tabs with 3 spaces
		const normalizedText = this.text.replace(/\t/g, "   ");

		// Reduce margins when necessary so content and padding fit within the available width.
		const paddingX = Math.min(this.paddingX, Math.max(0, Math.floor((width - 1) / 2)));
		const contentWidth = Math.max(1, width - paddingX * 2);

		// Wrap text (this preserves ANSI codes but does NOT pad). A host
		// contiguous run supplies immutable independently rendered records:
		// each record gets a fresh ANSI tracker and only copy carry crosses.
		let wrappedLines: readonly string[];
		let wrappedSelection: readonly WrapRowSelection[];
		if (this.renderedRecords !== undefined) {
			const lines: string[] = [];
			const selection: WrapRowSelection[] = [];
			let carry = "";
			for (let index = 0; index < this.renderedRecords.length; index++) {
				const record = this.renderedRecords[index]!.replace(/\t/g, "   ");
				const sourceRow = this.selectionSourceRows?.[index];
				const result = wrapTextWithAnsiWithSelection(
					record,
					contentWidth,
					sourceRow === undefined ? undefined : [sourceRow],
					index === 0 ? undefined : "\n",
					carry,
				);
				carry = result.carryJoin;
				for (let lineIndex = 0; lineIndex < result.lines.length; lineIndex++) {
					lines.push(result.lines[lineIndex]!);
					selection.push(result.selection[lineIndex]!);
				}
			}
			wrappedLines = lines;
			wrappedSelection = selection;
		} else {
			// The ordinary path consumes the wrapper's own arrays directly:
			// copying them would add an unbounded O(rows) allocation and a
			// variadic argument expansion for no independent responsibility.
			const wrap = wrapTextWithAnsiWithSelection(normalizedText, contentWidth, this.selectionSourceRows);
			wrappedLines = wrap.lines;
			wrappedSelection = wrap.selection;
		}

		// Add margins and background to each line
		const leftMargin = " ".repeat(paddingX);
		const rightMargin = " ".repeat(paddingX);
		const contentLines: string[] = [];
		const contentMetadata: RowSelectionMeta[] = [];

		for (let index = 0; index < wrappedLines.length; index++) {
			const line = wrappedLines[index]!;
			const trace = wrappedSelection[index]!;
			const row = this.paddingY + contentLines.length;
			// Every ordinary Text output is owned by THIS Text and its final
			// output row; the source row only supplies spans and the exact join.
			const owner = this;
			const ownerRow = row;
			if (trace.kind === "content") {
				const shifted = shiftSelectionRow(
					{
						kind: "content",
						spans: trace.spans,
						joinBefore: trace.joinBefore,
						owner,
						row: ownerRow,
					},
					paddingX,
				);
				contentMetadata.push(shifted);
			} else {
				contentMetadata.push({
					kind: trace.kind,
					spans: [],
					joinBefore: trace.joinBefore,
					owner,
					row: ownerRow,
				});
			}
			// Add margins
			const lineWithMargins = leftMargin + line + rightMargin;

			// Apply background if specified (this also pads to full width)
			if (this.customBgFn) {
				contentLines.push(applyBackgroundToLine(lineWithMargins, width, this.customBgFn));
			} else {
				// No background - just pad to width with spaces
				const visibleLen = visibleWidth(lineWithMargins);
				const paddingNeeded = Math.max(0, width - visibleLen);
				contentLines.push(lineWithMargins + " ".repeat(paddingNeeded));
			}
		}

		// Add top/bottom padding (empty lines)
		const emptyLine = " ".repeat(width);
		const emptyLines: string[] = [];
		for (let i = 0; i < this.paddingY; i++) {
			const line = this.customBgFn ? applyBackgroundToLine(emptyLine, width, this.customBgFn) : emptyLine;
			emptyLines.push(line);
		}

		const result = [...emptyLines, ...contentLines, ...emptyLines];
		const metadata: RowSelectionMeta[] = [
			...emptyLines.map((_line, index) => ({
				kind: "layout" as const,
				spans: [],
				joinBefore: undefined,
				owner: this,
				row: index,
			})),
			...contentMetadata,
			...emptyLines.map((_line, index) => ({
				kind: "layout" as const,
				spans: [],
				joinBefore: undefined,
				owner: this,
				row: this.paddingY + contentLines.length + index,
			})),
		];
		flattenLines(result);
		bindSelectionRowMetadata(result, metadata);

		// Update cache
		this.cachedText = this.text;
		this.cachedWidth = width;
		this.cachedLines = result;

		return result.length > 0 ? result : [""];
	}
}
