/**
 * Sparse selection metadata bound to the exact render array it describes.
 *
 * The renderer keeps producing `string[]`. A producer that knows which terminal
 * cells of a row are copyable content binds an immutable sidecar to the SAME
 * array. The binding is a WeakMap entry, so the metadata lives and dies with
 * the render array: it never becomes a second document, never survives a
 * replacement, and never grows a session-long index. An array without an entry
 * is legacy text (the historical physical-row copy).
 *
 * Coordinates are 0-based half-open terminal cells. `owner` is the actual
 * rendered occurrence (component instance), never a text hash or message id;
 * `row` is that owner's local visual row. (dsh-pi-tui divergence X081.)
 */

export type CellSpan = Readonly<{ startCol: number; endCol: number }>;

export type RowSelectionMeta = Readonly<{
	kind: "content" | "blank" | "layout" | "legacy";
	/** Sorted, disjoint copyable cell ranges. A normal content row has one span. */
	spans: readonly CellSpan[];
	/**
	 * The exact text between the preceding selected row and this one when that
	 * boundary is proven adjacent: `""`, omitted spaces, or a logical newline
	 * (`"\n"` plus any omitted indentation). `undefined` is a hard boundary.
	 */
	joinBefore: string | undefined;
	owner: object;
	row: number;
	/** Soft-wrap fragment ordinal, only for an explicitly supplied prewrapped input row. */
	part?: number;
}>;

const rowMetadata = new WeakMap<readonly string[], readonly RowSelectionMeta[]>();

/** The sidecar bound to exactly this render array, or undefined for legacy text. */
export function getSelectionRowMetadata(rows: readonly string[]): readonly RowSelectionMeta[] | undefined {
	return rowMetadata.get(rows);
}

/**
 * Bind an immutable sidecar to the exact array that is published to the render
 * consumer. Returns the same array so a producer can use it inline.
 */
export function bindSelectionRowMetadata<T extends string[]>(
	rows: T,
	metadata: readonly RowSelectionMeta[],
): T {
	if (metadata.length !== rows.length) {
		throw new Error(`selection metadata covers ${metadata.length} of ${rows.length} rendered rows`);
	}
	rowMetadata.set(rows, metadata);
	return rows;
}

/** Copy metadata onto a different array of the same row count (e.g. a scrollbar-padded render). */
export function copySelectionRowMetadata(
	target: string[],
	source: readonly string[],
): string[] {
	const metadata = rowMetadata.get(source);
	if (metadata !== undefined) rowMetadata.set(target, metadata);
	return target;
}

export function contentSelectionRow(
	owner: object,
	row: number,
	spans: readonly CellSpan[],
	joinBefore: string | undefined,
	part?: number,
): RowSelectionMeta {
	return part === undefined
		? { kind: "content", spans, joinBefore, owner, row }
		: { kind: "content", spans, joinBefore, owner, row, part };
}

export function layoutSelectionRow(owner: object, row: number): RowSelectionMeta {
	return { kind: "layout", spans: [], joinBefore: undefined, owner, row };
}

export function blankSelectionRow(owner: object, row: number, joinBefore: string | undefined): RowSelectionMeta {
	return { kind: "blank", spans: [], joinBefore, owner, row };
}

export function legacySelectionRow(owner: object, row: number): RowSelectionMeta {
	return { kind: "legacy", spans: [], joinBefore: undefined, owner, row };
}

/** Shift a row's copyable columns, e.g. after a producer adds a left prefix/padding. */
export function shiftSelectionRow(meta: RowSelectionMeta, shift: number): RowSelectionMeta {
	if (shift === 0 || meta.spans.length === 0) return meta;
	return {
		...meta,
		spans: meta.spans.map((span) => ({ startCol: span.startCol + shift, endCol: span.endCol + shift })),
	};
}

/** Intersect a row's spans with `[startCol, endCol)` and return the remaining ranges. */
export function clampSelectionSpans(
	spans: readonly CellSpan[],
	startCol: number,
	endCol: number,
): readonly CellSpan[] {
	const clamped: CellSpan[] = [];
	for (const span of spans) {
		const start = Math.max(span.startCol, startCol);
		const end = Math.min(span.endCol, endCol);
		if (end > start) clamped.push({ startCol: start, endCol: end });
	}
	return clamped;
}

/** The copyable columns of one rendered row. */
export function selectionRowSpans(meta: RowSelectionMeta | undefined, line: string): readonly CellSpan[] | undefined {
	if (meta === undefined) return undefined;
	if (meta.kind !== "content") return [];
	return meta.spans;
}
