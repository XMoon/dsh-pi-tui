import type { AutocompleteItem, AutocompleteProvider, AutocompleteSuggestions } from "../autocomplete.ts";
import { getKeybindings } from "../keybindings.ts";
import { decodePrintableKey, matchesKey } from "../keys.ts";
import { KillRing } from "../kill-ring.ts";
import {
	type Component,
	CURSOR_MARKER,
	type Focusable,
	renderFakeCursor,
	type TUI,
	type TuiMouseDispatchResult,
	type TuiMouseEvent,
	type TuiMouseEventResult,
} from "../tui.ts";
import { UndoStack } from "../undo-stack.ts";
import {
	autocompleteBoundaryRegex,
	autocompleteSeparatorRegex,
	cjkBreakRegex,
	getGraphemeSegmenter,
	getWordSegmenter,
	isWhitespaceChar,
	sliceByColumn,
	visibleWidth,
} from "../utils.ts";
import { findWordBackward, findWordForward } from "../word-navigation.ts";
import { SelectList, type SelectListLayoutOptions, type SelectListTheme } from "./select-list.ts";

const graphemeSegmenter = getGraphemeSegmenter();
const wordSegmenter = getWordSegmenter();

/** Regex matching paste markers like `[paste #1 +123 lines]` or `[paste #2 1234 chars]`. */
const PASTE_MARKER_REGEX = /\[paste #(\d+)( (\+\d+ lines|\d+ chars))?\]/g;

/** Non-global version for single-segment testing. */
const PASTE_MARKER_SINGLE = /^\[paste #(\d+)( (\+\d+ lines|\d+ chars))?\]$/;

/** Check if a segment is a paste marker (i.e. was merged by segmentWithMarkers). */
function isPasteMarker(segment: string): boolean {
	return segment.length >= 10 && PASTE_MARKER_SINGLE.test(segment);
}

/**
 * Pastes larger than this are NOT stored in the pastes map: a stored paste
 * is cloned into every undo snapshot, so a multi-MB paste multiplies its
 * memory across the whole undo stack. Beyond the cap the marker trade-off
 * reverses — expand inline like ordinary multi-line text.
 * (dsh-pi-tui divergence X004A.)
 */
const MAX_PASTE_STORED_CHARS = 256 * 1024;

/**
 * The canonical draft-image placeholder grammar
 * (`[image #<id> (<width>×<height>)]`). The Editor never resolves these
 * tokens — the host owns the draft store — but its narrow Undo
 * image-reference observation must only report CANONICAL tokens, never
 * arbitrary user text that happens to mention an image.
 * (dsh-pi-tui divergence X064.)
 */
const DRAFT_IMAGE_PLACEHOLDER_REGEX = /\[image #\d+ \(\d+×\d+\)\]/g;

/**
 * Upper bound for the paste-body image-reference cache. The cache exists only
 * to avoid rescanning a stored paste body during undo-snapshot pushes; it must
 * never become a second long-lived owner of historical paste bodies. Only
 * bodies that actually contain a canonical image placeholder are cached, and
 * the few most recently used ones are kept (X064).
 */
const MAX_PASTE_IMAGE_CACHE_ENTRIES = 8;

/**
 * A segmenter that wraps Intl.Segmenter and merges graphemes that fall
 * within paste markers into single atomic segments.  This makes cursor
 * movement, deletion, word-wrap, etc. treat paste markers as single units.
 *
 * Only markers whose numeric ID exists in `validIds` are merged.
 */
function segmentWithMarkers(
	text: string,
	baseSegmenter: Intl.Segmenter,
	validIds: Set<number>,
): Iterable<Intl.SegmentData> {
	// Fast path: no paste markers in the text or no valid IDs.
	if (validIds.size === 0 || !text.includes("[paste #")) {
		return baseSegmenter.segment(text);
	}

	// Find all marker spans with valid IDs.
	const markers: Array<{ start: number; end: number }> = [];
	for (const m of text.matchAll(PASTE_MARKER_REGEX)) {
		const id = Number.parseInt(m[1]!, 10);
		if (!validIds.has(id)) continue;
		markers.push({ start: m.index, end: m.index + m[0].length });
	}
	if (markers.length === 0) {
		return baseSegmenter.segment(text);
	}

	// Build merged segment list.
	const baseSegments = baseSegmenter.segment(text);
	const result: Intl.SegmentData[] = [];
	let markerIdx = 0;

	for (const seg of baseSegments) {
		// Skip past markers that are entirely before this segment.
		while (markerIdx < markers.length && markers[markerIdx]!.end <= seg.index) {
			markerIdx++;
		}

		const marker = markerIdx < markers.length ? markers[markerIdx]! : null;

		if (marker && seg.index >= marker.start && seg.index < marker.end) {
			// This segment falls inside a marker.
			// If this is the first segment of the marker, emit a merged segment.
			if (seg.index === marker.start) {
				const markerText = text.slice(marker.start, marker.end);
				result.push({
					segment: markerText,
					index: marker.start,
					input: text,
				});
			}
			// Otherwise skip (already merged into the first segment).
		} else {
			result.push(seg);
		}
	}

	return result;
}

/**
 * Represents a chunk of text for word-wrap layout.
 * Tracks both the text content and its position in the original line.
 */
export interface TextChunk {
	text: string;
	startIndex: number;
	endIndex: number;
}

/**
 * Split a line into word-wrapped chunks.
 * Wraps at word boundaries when possible, falling back to character-level
 * wrapping for words longer than the available width.
 *
 * @param line - The text line to wrap
 * @param maxWidth - Maximum visible width per chunk
 * @param preSegmented - Optional pre-segmented graphemes (e.g. with paste-marker awareness).
 *                       When omitted the default Intl.Segmenter is used.
 * @returns Array of chunks with text and position information
 */
export function wordWrapLine(line: string, maxWidth: number, preSegmented?: Intl.SegmentData[]): TextChunk[] {
	if (!line || maxWidth <= 0) {
		return [{ text: "", startIndex: 0, endIndex: 0 }];
	}

	const lineWidth = visibleWidth(line);
	if (lineWidth <= maxWidth) {
		return [{ text: line, startIndex: 0, endIndex: line.length }];
	}

	const chunks: TextChunk[] = [];
	const segments = preSegmented ?? [...graphemeSegmenter.segment(line)];

	let currentWidth = 0;
	let chunkStart = 0;

	// Wrap opportunity: the position after the last whitespace before a non-whitespace
	// grapheme, i.e. where a line break is allowed.
	let wrapOppIndex = -1;
	let wrapOppWidth = 0;

	for (let i = 0; i < segments.length; i++) {
		const seg = segments[i]!;
		const grapheme = seg.segment;
		const gWidth = visibleWidth(grapheme);
		const charIndex = seg.index;
		const isWs = !isPasteMarker(grapheme) && isWhitespaceChar(grapheme);

		// Overflow check before advancing.
		if (currentWidth + gWidth > maxWidth) {
			if (wrapOppIndex >= 0 && currentWidth - wrapOppWidth + gWidth <= maxWidth) {
				// Backtrack to last wrap opportunity (the remaining content
				// plus the current grapheme still fits within maxWidth).
				chunks.push({ text: line.slice(chunkStart, wrapOppIndex), startIndex: chunkStart, endIndex: wrapOppIndex });
				chunkStart = wrapOppIndex;
				currentWidth -= wrapOppWidth;
			} else if (chunkStart < charIndex) {
				// No viable wrap opportunity: force-break at current position.
				// This also handles the case where backtracking to a word
				// boundary wouldn't help because the remaining content plus
				// the current grapheme (e.g. a wide character) still exceeds
				// maxWidth.
				chunks.push({ text: line.slice(chunkStart, charIndex), startIndex: chunkStart, endIndex: charIndex });
				chunkStart = charIndex;
				currentWidth = 0;
			}
			wrapOppIndex = -1;
		}

		if (gWidth > maxWidth) {
			// Single atomic segment wider than maxWidth (e.g. paste marker
			// in a narrow terminal). Re-wrap it at grapheme granularity.

			// The segment remains logically atomic for cursor
			// movement / editing — the split is purely visual for word-wrap layout.
			const subSegments = [...graphemeSegmenter.segment(grapheme)];
			if (subSegments.length <= 1) {
				// An indivisible grapheme wider than maxWidth (e.g. a CJK
				// character at maxWidth 1) cannot be split further —
				// re-wrapping it would recurse forever. Keep it as the
				// current open chunk and let it overflow by one column;
				// the TUI paint layer truncates overwide lines.
				// (dsh-pi-tui divergence X034.)
				currentWidth = gWidth;
				wrapOppIndex = -1;
				continue;
			}
			const subChunks = wordWrapLine(grapheme, maxWidth, subSegments);
			for (let j = 0; j < subChunks.length - 1; j++) {
				const sc = subChunks[j]!;
				chunks.push({ text: sc.text, startIndex: charIndex + sc.startIndex, endIndex: charIndex + sc.endIndex });
			}
			const last = subChunks[subChunks.length - 1]!;
			chunkStart = charIndex + last.startIndex;
			currentWidth = visibleWidth(last.text);
			wrapOppIndex = -1;
			continue;
		}

		// Advance.
		currentWidth += gWidth;

		// Record wrap opportunity: whitespace followed by non-whitespace
		// (multiple spaces join; the break point is after the last space),
		// or at a boundary where either side is CJK (CJK allows breaking
		// between any adjacent characters).
		const next = segments[i + 1];
		if (isWs && next && (isPasteMarker(next.segment) || !isWhitespaceChar(next.segment))) {
			wrapOppIndex = next.index;
			wrapOppWidth = currentWidth;
		} else if (!isWs && next && !isWhitespaceChar(next.segment)) {
			const isCjk = !isPasteMarker(grapheme) && cjkBreakRegex.test(grapheme);
			const nextIsCjk = !isPasteMarker(next.segment) && cjkBreakRegex.test(next.segment);
			if (isCjk || nextIsCjk) {
				wrapOppIndex = next.index;
				wrapOppWidth = currentWidth;
			}
		}
	}

	// Push final chunk.
	chunks.push({ text: line.slice(chunkStart), startIndex: chunkStart, endIndex: line.length });

	return chunks;
}

// Kitty CSI-u sequences for printable keys, including optional shifted/base codepoints.
interface EditorState {
	lines: string[];
	cursorLine: number;
	cursorCol: number;
}

/** Undo snapshot: editor text state plus the paste registry. */
interface EditorSnapshot {
	state: EditorState;
	pastes: Map<number, string>;
	pasteCounter: number;
}

interface LayoutLine {
	text: string;
	hasCursor: boolean;
	cursorPos?: number;
}

/** One visual row: a wrapped chunk of a logical line. */
interface VisualLine {
	logicalLine: number;
	startCol: number;
	length: number;
	text: string;
}

/** The wrapped rows of the text at one width, and what they were built from. */
interface VisualLayout {
	width: number;
	/** The logical lines the rows were built from, compared line by line to find out whether they are current. */
	lines: readonly string[];
	/** Paste ids the rows were built with: lines with paste markers wrap their valid markers as one unit. */
	pasteIds: Set<number>;
	/** Wrapped chunks by logical line text, reused by the next build for lines that did not change. */
	chunks: Map<string, TextChunk[]>;
	rows: VisualLine[];
	/** Index of each logical line's first row. */
	firstRows: number[];
}

export interface EditorTheme {
	borderColor: (str: string) => string;
	selectList: SelectListTheme;
}

export interface EditorOptions {
	paddingX?: number;
	autocompleteMaxVisible?: number;
}

const SLASH_COMMAND_SELECT_LIST_LAYOUT: SelectListLayoutOptions = {
	minPrimaryColumnWidth: 12,
	maxPrimaryColumnWidth: 32,
};

const ATTACHMENT_AUTOCOMPLETE_DEBOUNCE_MS = 20;
const DEFAULT_AUTOCOMPLETE_TRIGGER_CHARACTERS = ["@", "#"];
// Unquoted completions end at whitespace or CJK punctuation; quoted paths may contain either.
const unquotedAutocompleteSuffixRegex = new RegExp(`(?:(?!${autocompleteSeparatorRegex.source}).)*`, "u");
// Trigger tokens may be wrapped in prose, e.g. "(@src/foo" or "`@src/foo".
const autocompleteTokenStartSource = `${autocompleteBoundaryRegex.source}[([{<\`]*`;

function escapeCharacterClass(value: string): string {
	return value.replace(/[\\^$.*+?()[\]{}|-]/g, "\\$&");
}

function buildTriggerPattern(triggerCharacters: string[]): RegExp {
	return new RegExp(
		`${autocompleteTokenStartSource}(?:@"[^"]*|[${triggerCharacters.map(escapeCharacterClass).join("")}]${unquotedAutocompleteSuffixRegex.source})$`,
		"u",
	);
}

function buildDebouncePattern(triggerCharacters: string[]): RegExp {
	const escapedWithoutAt = triggerCharacters.filter((character) => character !== "@").map(escapeCharacterClass);
	return new RegExp(
		`${autocompleteTokenStartSource}(?:@(?:"[^"]*|${unquotedAutocompleteSuffixRegex.source})|[${escapedWithoutAt.join("")}]${unquotedAutocompleteSuffixRegex.source})$`,
		"u",
	);
}

/**
 * A completion item's `trigger` (the `@` of a file search) that the editor removed from the text: the `trigger`
 * itself, its `line` and `col`, the line's text before it, and the token inserted there. The editor puts it back only
 * in the lines it passes to the provider, while the cursor stays in that token.
 */
type RemovedTrigger = { trigger: string; line: number; col: number; before: string; inserted: string };

/**
 * The token an open autocomplete list replaces, as the provider saw it (completionView): its `line`, its `start`, the
 * line's text `before` it, and the token `text` and the provider's `prefix` for it then.
 */
type AutocompleteToken = { line: number; start: number; before: string; text: string; prefix: string };

// The text from a removed trigger to the cursor while completion continues: an unquoted path or an open quoted one.
const removedTriggerTokenRegex = new RegExp(`^(?:"[^"]*|${unquotedAutocompleteSuffixRegex.source})$`, "u");

function createScrollBorder(direction: "↑" | "↓", hiddenLineCount: number, width: number): string {
	const availableWidth = Math.max(0, width);
	const label = ` ${direction} ${hiddenLineCount} more `;
	const labelWidth = visibleWidth(label);
	if (labelWidth + 2 <= availableWidth) {
		const leftWidth = Math.floor((availableWidth - labelWidth) / 2);
		return "─".repeat(leftWidth) + label + "─".repeat(availableWidth - leftWidth - labelWidth);
	}

	const indicator = `─── ${direction} ${hiddenLineCount} more `;
	const remaining = availableWidth - visibleWidth(indicator);
	if (remaining >= 0) return indicator + "─".repeat(remaining);

	const ellipsis = "...".slice(0, availableWidth);
	const indicatorWidth = availableWidth - visibleWidth(ellipsis);
	return sliceByColumn(indicator, 0, indicatorWidth, true) + ellipsis;
}

export class Editor implements Component, Focusable {
	private state: EditorState = {
		lines: [""],
		cursorLine: 0,
		cursorCol: 0,
	};

	/** Focusable interface - set by TUI when focus changes */
	focused: boolean = false;

	/** The open autocomplete menu receives fullscreen viewport keys, such as PageUp/PageDown. */
	get capturesViewportInput(): boolean {
		return this.autocompleteState !== null;
	}

	protected tui: TUI;
	private theme: EditorTheme;
	private paddingX: number = 0;

	// Store last render geometry for cursor navigation and mouse hit-testing.
	private lastWidth: number = 80;
	// Cursor movement and rendering share it; without it every key wrapped the whole text several times.
	private visualLayout?: VisualLayout;
	private renderedVisibleLineCount = 1;
	private renderedAutocompleteHeight = 0;
	/** The autocomplete list that was ACTUALLY PAINTED last (mouse
	 * parity): an async suggestion swap between paint and pointer event
	 * must not let the new list eat a click aimed at the old screen. */
	private renderedAutocompleteList: SelectList | undefined;
	/** The autocomplete list the press started on (mouse parity): a click
	 * may only act on the exact list instance that was pressed. */
	private mousePressedAutocompleteList: SelectList | undefined;

	// Vertical scrolling support
	private scrollOffset: number = 0;

	// Border color (can be changed dynamically)
	public borderColor: (str: string) => string;

	// Autocomplete support
	private autocompleteProvider?: AutocompleteProvider;
	private autocompleteTriggerCharacters = [...DEFAULT_AUTOCOMPLETE_TRIGGER_CHARACTERS];
	private autocompleteTriggerPattern = buildTriggerPattern(this.autocompleteTriggerCharacters);
	private autocompleteDebouncePattern = buildDebouncePattern(this.autocompleteTriggerCharacters);
	private autocompleteList?: SelectList;
	private autocompleteState: "regular" | "force" | null = null;
	private autocompletePrefix: string = "";
	// The token the open list was computed for, to apply its items to the token as it is now (currentAutocompletePrefix).
	private autocompleteToken?: AutocompleteToken;
	private autocompleteMaxVisible: number = 5;
	private autocompleteAbort?: AbortController;
	private autocompleteDebounceTimer?: ReturnType<typeof setTimeout>;
	private autocompleteStartToken: number = 0;
	private autocompleteRequestId: number = 0;
	// The trigger of the last applied completion item, removed from the text (see insertCompletion). completionView
	// forgets it once the token changed; submit, replaced text (setText, history), undo and a new provider forget it at
	// once, since matching text there would revive it where no completion happened.
	private removedTrigger?: RemovedTrigger;

	// Paste tracking for large pastes
	private pastes: Map<number, string> = new Map();
	private pasteCounter: number = 0;

	// Bracketed paste mode buffering
	private pasteBuffer: string = "";
	private isInPaste: boolean = false;

	// Prompt history for up/down navigation
	private history: string[] = [];
	private historyIndex: number = -1; // -1 = not browsing, 0 = most recent, 1 = older, etc.
	private historyDraft: EditorState | null = null;
	private hostHistoryDraft: unknown = undefined;

	/**
	 * Called when a history entry is recalled, before it is put into the buffer.
	 * Return the text to display, or `undefined` to use the entry as-is. Lets the
	 * host decorate entries (e.g. strip a marker) and react to recalls (e.g.
	 * switch input mode) without touching editor internals. (dsh-pi-tui
	 * divergence X029.)
	 */
	public onRecall?: (entry: string, direction: 1 | -1) => string | undefined;
	/**
	 * Called when entering history browsing, to capture host state that should be
	 * saved alongside the editor draft. The returned value is passed to
	 * `onHistoryDraftRestore` when the user navigates back to the draft, so the
	 * host can restore state the editor does not own (e.g. an input mode).
	 * (dsh-pi-tui divergence X029.)
	 */
	public onHistoryDraftSave?: () => unknown;
	/** Called with the value from `onHistoryDraftSave` when the draft is restored. (dsh-pi-tui divergence X029.) */
	public onHistoryDraftRestore?: (state: unknown) => void;

	// Kill ring for Emacs-style kill/yank operations
	private killRing = new KillRing();
	private lastAction: "kill" | "yank" | "type-word" | null = null;

	// Character jump mode
	private jumpMode: "forward" | "backward" | null = null;

	// Preferred visual column for vertical cursor movement (sticky column)
	private preferredVisualCol: number | null = null;

	// When the cursor is snapped to the start of an atomic segment, e.g. a
	// paste marker, cursorCol no longer reflects where the cursor would have
	// landed. This field stores the pre-snap cursorCol so that the next
	// vertical move can resolve it to a visual column on whatever VL it belongs
	// to.
	private snappedFromCursorCol: number | null = null;

	// Undo support
	private undoStack = new UndoStack<EditorSnapshot>();
	/** How many current Undo snapshots reference each canonical draft-image
	 *  placeholder (raw document lines AND stored paste bodies). Maintained
	 *  incrementally on push/pop/clear/trim so the host can reconcile its
	 *  undo-retention leases without re-scanning paste bodies per keystroke
	 *  (X064). */
	private readonly undoImageRefCounts = new Map<string, number>();
	/** Canonical placeholders contained in one stored paste body, cached by
	 *  (paste id, body identity): paste bodies are immutable strings, so an
	 *  unchanged body never needs another scan (X064). */
	private readonly pasteImagePlaceholders = new Map<number, { body: string; placeholders: readonly string[] }>();

	public onSubmit?: (text: string) => void;
	/** Pre-clear submit ADMISSION (dsh-pi-tui divergence X075): called with
	 *  the expanded submitted value BEFORE {@link onBeforeSubmitClear} and
	 *  before any draft/undo/paste-registry mutation. Returning `false` (or
	 *  throwing) aborts THIS submit gesture as if it never started: the draft,
	 *  caret, paste registry and Undo history stay exactly as they were, and
	 *  no history row/ack/business dispatch happens. The host uses it for the
	 *  one refusal that cannot be expressed after the clear: a terminal
	 *  pasted image path whose attachment read is still in flight. */
	public onMaySubmit?: (text: string) => boolean;
	/** Called with the submitted text immediately BEFORE the draft/undo clear.
	 *  The host reserves submission-time resources first and returns a ONE-SHOT
	 *  release: it runs in a finally after the synchronous clear + onSubmit
	 *  dispatch (on success and on throw), so the business owner can take over
	 *  in the same call stack. A throw aborts the submit BEFORE any clear.
	 *  (X064.) */
	public onBeforeSubmitClear?: (text: string) => (() => void) | undefined;
	/** The draft/undo clear RETIRED this editor's Undo history: no snapshot can
	 *  restore an earlier draft any more. Fired after `undoStack.clear()` and
	 *  before `onChange("")`, so the host releases its undo-retention leases
	 *  while the clear is still synchronous. (X064.) */
	public onUndoHistoryRetired?: () => void;
	public onChange?: (text: string) => void;
	/** The Down-admission's editor-owned facts MAY have changed (dsh-pi-tui
	 * divergence X063 — the admission is a visual-line + transient-mode
	 * fact the base editor exposes no onChange for). The reason names the
	 * transition class: consecutive events may carry the same visual-line
	 * truth and still flip admission (for example autocomplete open/close at
	 * an unchanged cursor). Fired after:
	 * - "navigation": cursor movement (Up/Down/PageUp/PageDown, Left/Right,
	 *   word/line jumps and mouse repositioning);
	 * - "autocomplete": the dropdown opened or closed;
	 * - "history": history browsing changed;
	 * - "paste": a bracketed paste completed;
	 * - "programmatic": setText/setTextAndCursor/clear changed document or cursor;
	 * - "jump": jump mode armed, cancelled, completed or aborted.
	 * The payload is the post-transition raw boundary; the host may consume it
	 * in the same turn while the classifier still checks live mode gates. */
	public onVisualLineBoundaryChanged?: (reason: "navigation" | "autocomplete" | "history" | "paste" | "programmatic" | "jump", onLastVisualLine: boolean) => void;
	public disableSubmit: boolean = false;

	constructor(tui: TUI, theme: EditorTheme, options: EditorOptions = {}) {
		this.tui = tui;
		this.theme = theme;
		this.borderColor = theme.borderColor;
		const paddingX = options.paddingX ?? 0;
		this.paddingX = Number.isFinite(paddingX) ? Math.max(0, Math.floor(paddingX)) : 0;
		const maxVisible = options.autocompleteMaxVisible ?? 5;
		this.autocompleteMaxVisible = Number.isFinite(maxVisible) ? Math.max(3, Math.min(20, Math.floor(maxVisible))) : 5;
	}

	/** Set of currently valid paste IDs, for marker-aware segmentation. */
	private validPasteIds(): Set<number> {
		return new Set(this.pastes.keys());
	}

	/** Segment text with paste-marker awareness, only merging markers with valid IDs. */
	private segment(text: string, mode: "word" | "grapheme"): Iterable<Intl.SegmentData> {
		return segmentWithMarkers(text, mode === "word" ? wordSegmenter : graphemeSegmenter, this.validPasteIds());
	}

	getPaddingX(): number {
		return this.paddingX;
	}

	setPaddingX(padding: number): void {
		const newPadding = Number.isFinite(padding) ? Math.max(0, Math.floor(padding)) : 0;
		if (this.paddingX !== newPadding) {
			this.paddingX = newPadding;
			this.tui.requestRender();
		}
	}

	getAutocompleteMaxVisible(): number {
		return this.autocompleteMaxVisible;
	}

	setAutocompleteMaxVisible(maxVisible: number): void {
		const newMaxVisible = Number.isFinite(maxVisible) ? Math.max(3, Math.min(20, Math.floor(maxVisible))) : 5;
		if (this.autocompleteMaxVisible !== newMaxVisible) {
			this.autocompleteMaxVisible = newMaxVisible;
			this.tui.requestRender();
		}
	}

	setAutocompleteProvider(provider: AutocompleteProvider): void {
		this.cancelAutocomplete();
		this.removedTrigger = undefined;
		this.autocompleteProvider = provider;
		this.setAutocompleteTriggerCharacters(provider.triggerCharacters ?? []);
	}

	/**
	 * Add a prompt to history for up/down arrow navigation.
	 * A prompt already in history moves to the most recent position instead of being added twice.
	 */
	addToHistory(text: string): void {
		const trimmed = text.trim();
		if (!trimmed) return;
		// Callers re-add prompts when re-rendering a session (tree navigation, fork, resume).
		const existing = this.history.indexOf(trimmed);
		if (existing !== -1) this.history.splice(existing, 1);
		this.history.unshift(trimmed);
		// Limit history size
		if (this.history.length > 100) {
			this.history.pop();
		}
	}

	private isEditorEmpty(): boolean {
		return this.state.lines.length === 1 && this.state.lines[0] === "";
	}

	private isOnFirstVisualLine(): boolean {
		return this.findCurrentVisualLine(this.getVisualLayout(this.lastWidth)) === 0;
	}

	private isOnLastVisualLine(): boolean {
		const layout = this.getVisualLayout(this.lastWidth);
		return this.findCurrentVisualLine(layout) === layout.rows.length - 1;
	}

	// X063 publish state: the LAST navigation move's wrap-map facts. A move
	// that built its own map (pageScroll, the Up/Down cursor move) publishes
	// the post-move cursor visual line; the shared notify reuses it instead
	// of rebuilding. A move with O(1) cursor bookkeeping (setCursorCol
	// paths) leaves it unset and the notify does the single authoritative
	// rebuild.
	private lastVisualLineCount: number | null = null;
	private lastCursorVisualLine: number | null = null;
	/** The last render's exact visual layout facts. Unlike the navigation
	 *  payload above, this survives until a newer frame is rendered so the
	 *  host can read the painted boundary without rebuilding the wrap map. */
	private lastRenderedVisualLineLayout: {
		layoutWidth: number;
		cursorVisualLine: number;
		visualLineCount: number;
	} | null = null;

	/** The X063 shared notify (dsh-pi-tui divergence X063): fire the host's
	 * observation callback for `reason`, consuming the move's own published
	 * wrap-map facts when present (else one authoritative rebuild). The
	 * callback ALWAYS fires — its post-transition boundary can be reused by
	 * the host in the same turn; the editor cannot know whether the host's
	 * painted hint still matches. */
	private notifyVisualLineBoundary(reason: "navigation" | "autocomplete" | "history" | "paste" | "programmatic" | "jump"): void {
		if (this.lastVisualLineCount === null || this.lastCursorVisualLine === null) {
			// No published facts: ONE authoritative rebuild (single map, both
			// facts read from it — review R8-F3).
			const layout = this.getVisualLayout(this.lastWidth);
			this.lastCursorVisualLine = this.findCurrentVisualLine(layout);
			this.lastVisualLineCount = layout.rows.length;
		}
		const onLast = this.lastCursorVisualLine === this.lastVisualLineCount - 1;
		this.lastVisualLineCount = null;
		this.lastCursorVisualLine = null;
		// The payload: the transition class PLUS the post-transition raw
		// boundary state (computed from the move's own map facts — review
		// R8-F3: never computed-and-discarded).
		this.onVisualLineBoundaryChanged?.(reason, onLast);
	}

	/**
	 * True only when a real Down press may leave THIS editor at the last visual
	 * line (fork divergence X063). The host cannot derive this from the logical
	 * cursor position: soft-wrapped lines, history browsing, autocomplete, jump
	 * mode and bracketed paste all change what Down means, and only the editor's
	 * own word-wrap layout knows where the cursor visually sits. The method is
	 * read-only and side-effect free; `expectedLayoutWidth` must be the SAME
	 * layout width `render()` used for the painted frame, so a stale caller
	 * width can never classify against a wrap map the user is not looking at.
	 * A current `onVisualLineBoundaryChanged` payload may supply the raw boundary
	 * so a same-turn host compose reuses the move's map facts. The private mode
	 * gates below are always checked against live editor state.
	 */
	protected canYieldDownAtLastVisualLine(expectedLayoutWidth: number, knownOnLastVisualLine?: boolean): boolean {
		return this.lastWidth === expectedLayoutWidth
			&& (knownOnLastVisualLine ?? this.isOnLastVisualLine())
			&& this.historyIndex === -1
			&& this.autocompleteState === null
			&& this.jumpMode === null
			&& !this.isInPaste;
	}

	/** The RAW last-visual-line state of the latest rendered layout (no mode
	 * gates; X063). `render()` already computed the exact cursor/line facts,
	 * so this baseline is O(1) and never rebuilds the visual map. A width that
	 * does not match the latest frame fails closed until that width is rendered.
	 * Read-only, side-effect free. */
	protected isOnLastVisualLineRaw(expectedLayoutWidth: number): boolean {
		const layout = this.lastRenderedVisualLineLayout;
		return this.lastWidth === expectedLayoutWidth
			&& layout !== null
			&& layout.layoutWidth === expectedLayoutWidth
			&& layout.cursorVisualLine === layout.visualLineCount - 1;
	}

	private navigateHistory(direction: 1 | -1): void {
		this.lastAction = null;
		if (this.history.length === 0) return;

		// When entering browse, capture host state up front so the host's
		// draft-save hook reads the browse-entry mode rather than a mode that
		// changes as entries are recalled. The captured value is only
		// committed to hostHistoryDraft once an entry is actually found.
		const entering = this.historyIndex === -1;
		const pendingHostDraft = entering ? this.onHistoryDraftSave?.() : undefined;

		// Up(-1) increases index, Down(1) decreases. The draft (-1) is always
		// reachable; stepping past either end is a no-op.
		const newIndex = this.historyIndex - direction;
		if (newIndex < -1 || newIndex >= this.history.length) return;

		// Capture state when first entering history browsing mode
		if (entering && newIndex >= 0) {
			this.pushUndoSnapshot();
			// Shallow copy: line strings are immutable, so the detached
			// array is a full snapshot (structuredClone would copy every
			// line's text on every history entry).
			this.historyDraft = {
				lines: [...this.state.lines],
				cursorLine: this.state.cursorLine,
				cursorCol: this.state.cursorCol,
			};
			this.hostHistoryDraft = pendingHostDraft;
		}

		this.historyIndex = newIndex;
		// X063 (review R7-F2): the caller (cursorUp/Down, the dedicated
		// history actions) notifies once after the move — firing here too
		// would double-notify on every recall.

		if (this.historyIndex === -1) {
			const draft = this.historyDraft;
			this.historyDraft = null;
			if (draft) {
				this.state = draft;
				this.preferredVisualCol = null;
				this.snappedFromCursorCol = null;
				this.scrollOffset = 0;
				if (this.hostHistoryDraft !== undefined) {
					this.onHistoryDraftRestore?.(this.hostHistoryDraft);
					this.hostHistoryDraft = undefined;
				}
				if (this.onChange) this.onChange(this.getText());
			} else {
				this.setTextInternal("");
			}
		} else {
			const rawEntry = this.history[this.historyIndex] || "";
			const entry = this.onRecall ? this.onRecall(rawEntry, direction) ?? rawEntry : rawEntry;
			this.setTextInternal(entry, direction === -1 ? "start" : "end");
		}
	}

	private exitHistoryBrowsing(): void {
		this.historyIndex = -1;
		this.historyDraft = null;
		this.hostHistoryDraft = undefined;
	}

	/**
	 * Drop every history entry (up/down recall) and leave browsing state.
	 * Used by hosts that swap the whole history context (a session switch to
	 * another workspace must not recall the previous workspace's inputs).
	 * The captured host draft is dropped too, so a stale draft state can
	 * never be restored into the new context. (dsh-pi-tui divergence X020.)
	 */
	clearHistory(): void {
		this.history = [];
		this.historyIndex = -1;
		this.historyDraft = null;
		this.hostHistoryDraft = undefined;
	}

	/** Internal setText that doesn't reset history state - used by navigateHistory */
	private setTextInternal(text: string, cursorPlacement: "start" | "end" = "end"): void {
		// Replaced text did not come from the completion that removed a trigger (see removedTrigger).
		this.removedTrigger = undefined;
		const lines = text.split("\n");
		this.state.lines = lines.length === 0 ? [""] : lines;
		this.state.cursorLine = cursorPlacement === "start" ? 0 : this.state.lines.length - 1;
		this.setCursorCol(cursorPlacement === "start" ? 0 : this.state.lines[this.state.cursorLine]?.length || 0);
		// Reset scroll - render() will adjust to show cursor
		this.scrollOffset = 0;

		if (this.onChange) {
			this.onChange(this.getText());
		}
		// X063: a document/cursor replacement moves the visual boundary with
		// no navigation event — the host hint follows (the recall path fires
		// its own "history" event too; the host deduplicates per event).
		this.notifyVisualLineBoundary("programmatic");
	}

	invalidate(): void {
		this.visualLayout = undefined;
	}

	protected renderTopBorder(width: number, hiddenLineCount: number): string {
		const border = hiddenLineCount > 0 ? createScrollBorder("↑", hiddenLineCount, width) : "─".repeat(width);
		return this.borderColor(border);
	}

	protected renderBottomBorder(width: number, hiddenLineCount: number): string {
		const border = hiddenLineCount > 0 ? createScrollBorder("↓", hiddenLineCount, width) : "─".repeat(width);
		return this.borderColor(border);
	}

	render(width: number): string[] {
		const maxPadding = Math.max(0, Math.floor((width - 1) / 2));
		const paddingX = Math.min(this.paddingX, maxPadding);
		const contentWidth = Math.max(1, width - paddingX * 2);

		// Layout width: with padding the cursor can overflow into it,
		// without padding we reserve 1 column for the cursor.
		const layoutWidth = Math.max(1, contentWidth - (paddingX ? 0 : 1));

		// Store for cursor navigation (must match wrapping width)
		this.lastWidth = layoutWidth;

		// Layout the text
		const layout = this.getVisualLayout(layoutWidth);
		const rowCount = layout.rows.length;

		// Calculate max visible lines: 30% of terminal height, minimum 5 lines
		const terminalRows = this.tui.terminal.rows;
		const maxVisibleLines = Math.max(5, Math.floor(terminalRows * 0.3));

		const cursorLineIndex = this.findCurrentVisualLine(layout);
		// X063: publish the exact painted boundary from the layout this render
		// already built; Footer refreshes must not rebuild a second wrap map.
		this.lastRenderedVisualLineLayout = {
			layoutWidth,
			cursorVisualLine: cursorLineIndex,
			visualLineCount: rowCount,
		};

		// Adjust scroll offset to keep cursor visible
		if (cursorLineIndex < this.scrollOffset) {
			this.scrollOffset = cursorLineIndex;
		} else if (cursorLineIndex >= this.scrollOffset + maxVisibleLines) {
			this.scrollOffset = cursorLineIndex - maxVisibleLines + 1;
		}

		// Clamp scroll offset to valid range
		const maxScrollOffset = Math.max(0, rowCount - maxVisibleLines);
		this.scrollOffset = Math.max(0, Math.min(this.scrollOffset, maxScrollOffset));

		// Only the visible rows become layout lines.
		const visibleLines = this.layoutRows(
			layout,
			this.scrollOffset,
			this.scrollOffset + maxVisibleLines,
			cursorLineIndex,
		);
		this.renderedVisibleLineCount = visibleLines.length;

		const result: string[] = [];
		const leftPadding = " ".repeat(paddingX);
		const rightPadding = leftPadding;

		// Render top border (with scroll indicator if scrolled down)
		result.push(this.renderTopBorder(width, this.scrollOffset));

		// Render each visible layout line
		// Emit hardware cursor marker when focused so TUI can position the
		// hardware cursor for IME candidate-window placement even while
		// autocomplete (e.g. slash-command menu) is visible.
		const emitCursorMarker = this.focused;

		for (const layoutLine of visibleLines) {
			let displayText = layoutLine.text;
			let lineVisibleWidth = visibleWidth(layoutLine.text);
			let cursorInPadding = false;

			// Add cursor if this line has it
			if (layoutLine.hasCursor && layoutLine.cursorPos !== undefined) {
				const before = displayText.slice(0, layoutLine.cursorPos);
				const after = displayText.slice(layoutLine.cursorPos);

				// Hardware cursor marker (zero-width, emitted before fake cursor for IME positioning)
				const marker = emitCursorMarker ? CURSOR_MARKER : "";

				if (after.length > 0) {
					// Cursor is on a character (grapheme) - replace it with highlighted version
					// Get the first grapheme from 'after'
					const afterGraphemes = [...this.segment(after, "grapheme")];
					const firstGrapheme = afterGraphemes[0]?.segment || "";
					const restAfter = after.slice(firstGrapheme.length);
					const cursor = renderFakeCursor(firstGrapheme);
					displayText = before + marker + cursor + restAfter;
					// lineVisibleWidth stays the same - we're replacing, not adding
				} else {
					// Cursor is at the end - add highlighted space
					const cursor = renderFakeCursor(" ");
					displayText = before + marker + cursor;
					lineVisibleWidth = lineVisibleWidth + 1;
					// If cursor overflows content width into the padding, flag it
					if (lineVisibleWidth > contentWidth && paddingX > 0) {
						cursorInPadding = true;
					}
				}
			}

			// Calculate padding based on actual visible width
			const padding = " ".repeat(Math.max(0, contentWidth - lineVisibleWidth));
			const lineRightPadding = cursorInPadding ? rightPadding.slice(1) : rightPadding;

			// Render the line (no side borders, just horizontal lines above and below)
			result.push(`${leftPadding}${displayText}${padding}${lineRightPadding}`);
		}

		// Render bottom border (with scroll indicator if more content below)
		const linesBelow = rowCount - (this.scrollOffset + visibleLines.length);
		result.push(this.renderBottomBorder(width, linesBelow));

		// Add autocomplete list if active
		this.renderedAutocompleteHeight = 0;
		if (this.autocompleteState && this.autocompleteList) {
			// The painted list is the one the user actually sees: mouse
			// dispatch is fenced to it (an async swap that has not
			// repainted must not receive a click aimed at the old list).
			this.renderedAutocompleteList = this.autocompleteList;
			const autocompleteResult = this.autocompleteList.render(contentWidth);
			this.renderedAutocompleteHeight = autocompleteResult.length;
			for (const line of autocompleteResult) {
				const lineWidth = visibleWidth(line);
				const linePadding = " ".repeat(Math.max(0, contentWidth - lineWidth));
				result.push(`${leftPadding}${line}${linePadding}${rightPadding}`);
			}
		} else {
			this.renderedAutocompleteList = undefined;
		}

		return result;
	}

	handleMouse(event: TuiMouseEvent): TuiMouseDispatchResult | TuiMouseEventResult | undefined {
		const autocompleteStartRow = this.renderedVisibleLineCount + 2;
		// Every press starts a fresh gesture: clear any latched pressed
		// list first (a rejected/fenced press must not leave an old list
		// that a later click could match).
		if (event.type === "press") {
			this.mousePressedAutocompleteList = undefined;
		}
		if (
			this.autocompleteState &&
			this.autocompleteList &&
			// The dispatch is fenced to the PAINTED list: an async swap
			// that has not repainted must not receive a click aimed at the
			// old screen (a slash click must never submit an unpainted
			// command).
			this.autocompleteList === this.renderedAutocompleteList &&
			event.y >= autocompleteStartRow &&
			event.y < autocompleteStartRow + this.renderedAutocompleteHeight
		) {
			if (event.type === "press") {
				this.mousePressedAutocompleteList = this.autocompleteList;
			}
			if (event.type === "click") {
				// A click may only act on the exact list instance that was
				// pressed (press A → repaint B → release must not activate
				// B). A mismatch releases the pressed identity.
				if (this.mousePressedAutocompleteList !== this.autocompleteList) {
					this.mousePressedAutocompleteList = undefined;
					return undefined;
				}
				this.mousePressedAutocompleteList = undefined;
			}
			const maxPadding = Math.max(0, Math.floor((event.width - 1) / 2));
			const paddingX = Math.min(this.paddingX, maxPadding);
			const contentWidth = Math.max(1, event.width - paddingX * 2);
			const result = this.autocompleteList.handleMouse?.({
				...event,
				x: event.x - paddingX,
				y: event.y - autocompleteStartRow,
				width: contentWidth,
				height: this.renderedAutocompleteHeight,
			});
			if (!result) return undefined;
			// The dispatch target/focus are rewritten to THIS editor: the
			// private SelectList is not mounted in the TUI tree, so X018
			// gesture liveness (isMouseTargetLive) would clear the gesture
			// on release and the synthetic click would never reach the
			// list. (The same private-inner-component wrapper pattern.)
			return {
				...result,
				...(result.focus ? { focusTarget: this } : {}),
				target: {
					component: this,
					originX: event.screenX - event.x,
					originY: event.screenY - event.y,
					width: event.width,
					height: event.height,
				},
			};
		}
		// A click that fell outside the painted autocomplete region (or a
		// fenced list) must not leave a latched pressed identity either.
		if (event.type === "click") {
			this.mousePressedAutocompleteList = undefined;
		}

		// Leave press/drag/release unhandled so the renderer's screen-level text
		// selection can run over the editor rows (drag to select, release to copy).
		// The renderer synthesizes a click when press and release land on the same
		// cell without movement, which is the gesture that positions the cursor.
		if (event.type !== "click" || event.button !== "left") return undefined;
		if (event.y <= 0 || event.y > this.renderedVisibleLineCount) return { handled: true, focus: true };

		const visualLines = this.getVisualLayout(this.lastWidth).rows;
		const visualLineIndex = this.scrollOffset + event.y - 1;
		const visualLine = visualLines[visualLineIndex];
		if (!visualLine) return { handled: true, focus: true };
		const logicalLine = this.state.lines[visualLine.logicalLine] ?? "";
		const chunkEnd = visualLine.startCol + visualLine.length;
		const chunk = logicalLine.slice(visualLine.startCol, chunkEnd);
		const maxPadding = Math.max(0, Math.floor((event.width - 1) / 2));
		const paddingX = Math.min(this.paddingX, maxPadding);
		const targetColumn = Math.max(0, event.x - paddingX);
		let visibleColumn = 0;
		let targetIndex = chunk.length;
		for (const grapheme of this.segment(chunk, "grapheme")) {
			const nextColumn = visibleColumn + visibleWidth(grapheme.segment);
			if (targetColumn < nextColumn) {
				targetIndex = grapheme.index;
				break;
			}
			visibleColumn = nextColumn;
		}
		// NOTE: upstream v0.85.1 (and current upstream main) force
		// targetIndex = lastGraphemeIndex when a click lands at/after the
		// end of a NON-last wrapped segment, placing the cursor one
		// grapheme BEFORE the segment end. The fork keeps the natural
		// end-of-segment position (chunk.length), matching the Input
		// clamp-to-end behavior. (dsh-pi-tui divergence X050
		// BUGFIX_MISSING_UPSTREAM.)

		this.state.cursorLine = visualLine.logicalLine;
		this.setCursorCol(visualLine.startCol + targetIndex);
		this.lastAction = null;
		this.exitHistoryBrowsing();
		if (this.autocompleteState) this.updateAutocomplete();
		// X063: a click repositions the cursor (and can leave history
		// browsing) with no keyboard event — the host hint follows.
		this.notifyVisualLineBoundary("navigation");
		return { handled: true, focus: true };
	}

	handleInput(data: string): void {
		// Any keyboard input terminates an unfinished autocomplete mouse
		// gesture: the document mutation can change the slash prefix while
		// the OLD suggestion list is still current and painted — a release
		// on the old cell must never submit the newly changed draft (the
		// stale /help onSelect would submit /hex).
		this.mousePressedAutocompleteList = undefined;
		const kb = getKeybindings();

		// Handle character jump mode (awaiting next character to jump to)
		if (this.jumpMode !== null) {
			// Cancel if the hotkey is pressed again (X063: the admission
			// flips back to admissible — notify).
			if (kb.matches(data, "tui.editor.jumpForward") || kb.matches(data, "tui.editor.jumpBackward")) {
				this.jumpMode = null;
				this.notifyVisualLineBoundary("jump");
				return;
			}

			const printable = decodePrintableKey(data) ?? (data.charCodeAt(0) >= 32 ? data : undefined);
			if (printable !== undefined) {
				// Printable character - perform the jump
				const direction = this.jumpMode;
				this.jumpMode = null;
				this.jumpToChar(printable, direction);
				// X063: completing a jump ends the armed-jump refusal even
				// when no matching character exists or the cursor stays on
				// the same visual line.
				this.notifyVisualLineBoundary("jump");
				return;
			}

			// Control character cancels the armed-jump refusal and then
			// falls through to normal handling.
			this.jumpMode = null;
			this.notifyVisualLineBoundary("jump");
		}

		// Handle bracketed paste mode
		if (data.includes("\x1b[200~")) {
			this.isInPaste = true;
			this.pasteBuffer = "";
			data = data.replace("\x1b[200~", "");
		}

		if (this.isInPaste) {
			this.pasteBuffer += data;
			const endIndex = this.pasteBuffer.indexOf("\x1b[201~");
			if (endIndex !== -1) {
				const pasteContent = this.pasteBuffer.substring(0, endIndex);
				if (pasteContent.length > 0) {
					this.handlePaste(pasteContent);
				}
				this.isInPaste = false;
				const remaining = this.pasteBuffer.substring(endIndex + 6);
				this.pasteBuffer = "";
				// X063: isInPaste flipping to false re-admits Down with no
				// cursor move — the host hint must hear the paste completion.
				if (remaining.length > 0) {
					this.handleInput(remaining);
					this.notifyVisualLineBoundary("paste");
				} else {
					this.notifyVisualLineBoundary("paste");
				}
				return;
			}
			return;
		}

		// Ctrl+C - let parent handle (exit/clear)
		if (kb.matches(data, "tui.input.copy")) {
			return;
		}

		// Undo
		if (kb.matches(data, "tui.editor.undo")) {
			this.undo();
			return;
		}

		// Handle autocomplete mode
		if (this.autocompleteState && this.autocompleteList) {
			if (kb.matches(data, "tui.select.cancel")) {
				this.cancelAutocomplete();
				return;
			}

			if (
				kb.matches(data, "tui.select.up") ||
				kb.matches(data, "tui.select.down") ||
				kb.matches(data, "tui.select.pageUp") ||
				kb.matches(data, "tui.select.pageDown")
			) {
				this.autocompleteList.handleInput(data);
				return;
			}

			if (kb.matches(data, "tui.input.tab")) {
				if (this.applySelectedCompletion() === "applied" && this.onChange) this.onChange(this.getText());
				return;
			}

			if (kb.matches(data, "tui.select.confirm")) {
				if (this.confirmAutocomplete() === "applied") {
					return;
				}
				// "submit" or "none": fall through to submit
			}
		}

		// Tab - trigger completion
		if (kb.matches(data, "tui.input.tab") && !this.autocompleteState) {
			this.handleTabCompletion();
			return;
		}

		// Deletion actions
		if (kb.matches(data, "tui.editor.deleteToLineEnd")) {
			this.deleteToEndOfLine();
			return;
		}
		if (kb.matches(data, "tui.editor.deleteToLineStart")) {
			this.deleteToStartOfLine();
			return;
		}
		if (kb.matches(data, "tui.editor.deleteWordBackward")) {
			this.deleteWordBackwards();
			return;
		}
		if (kb.matches(data, "tui.editor.deleteWordForward")) {
			this.deleteWordForward();
			return;
		}
		if (kb.matches(data, "tui.editor.deleteCharBackward")) {
			this.handleBackspace();
			return;
		}
		if (kb.matches(data, "tui.editor.deleteCharForward")) {
			this.handleForwardDelete();
			return;
		}

		// Kill ring actions
		if (kb.matches(data, "tui.editor.yank")) {
			this.yank();
			return;
		}
		if (kb.matches(data, "tui.editor.yankPop")) {
			this.yankPop();
			return;
		}

		// Dedicated history actions always browse entries instead of moving the cursor.
		if (kb.matches(data, "tui.editor.historyPrevious")) {
			this.cancelAutocomplete();
			this.navigateHistory(-1);
			this.notifyVisualLineBoundary("navigation");
			return;
		}
		if (kb.matches(data, "tui.editor.historyNext")) {
			this.cancelAutocomplete();
			this.navigateHistory(1);
			this.notifyVisualLineBoundary("navigation");
			return;
		}

		// Cursor movement actions (X063: LineStart/End and word jumps can
		// cross the last-visual-line boundary on hard-multiline or
		// soft-wrapped bodies — same notify contract as the arrow keys).
		if (kb.matches(data, "tui.editor.cursorLineStart")) {
			this.moveToLineStart();
			this.notifyVisualLineBoundary("navigation");
			return;
		}
		if (kb.matches(data, "tui.editor.cursorLineEnd")) {
			this.moveToLineEnd();
			this.notifyVisualLineBoundary("navigation");
			return;
		}
		if (kb.matches(data, "tui.editor.cursorWordLeft")) {
			this.moveWordBackwards();
			this.notifyVisualLineBoundary("navigation");
			return;
		}
		if (kb.matches(data, "tui.editor.cursorWordRight")) {
			this.moveWordForwards();
			this.notifyVisualLineBoundary("navigation");
			return;
		}

		// New line
		if (
			kb.matches(data, "tui.input.newLine") ||
			(data.charCodeAt(0) === 10 && data.length > 1) ||
			data === "\x1b\r" ||
			data === "\x1b[13;2~" ||
			(data.length > 1 && data.includes("\x1b") && data.includes("\r")) ||
			(data === "\n" && data.length === 1)
		) {
			if (this.shouldSubmitOnBackslashEnter(data, kb)) {
				this.handleBackspace();
				this.submitValue();
				return;
			}
			this.addNewLine();
			return;
		}

		// Submit (Enter) — the editor consults its OWN submit binding
		// (tui.editor.submit, X037): a host remap of the editor's
		// submission must not change what every plain Input submits on.
		if (kb.matches(data, "tui.editor.submit")) {
			if (this.disableSubmit) return;

			// Workaround for terminals without Shift+Enter support:
			// If char before cursor is \, delete it and insert newline instead of submitting.
			const currentLine = this.state.lines[this.state.cursorLine] || "";
			if (this.state.cursorCol > 0 && currentLine[this.state.cursorCol - 1] === "\\") {
				this.handleBackspace();
				this.addNewLine();
				return;
			}

			this.submitValue();
			return;
		}

		// Arrow key navigation (with history support). Every branch that can
		// move the cursor across a VISUAL line notifies the host afterwards
		// (dsh-pi-tui divergence X063): the host's on-demand Task Quick
		// admission is a visual-line fact, and its painted ↓ hint must track
		// the boundary. The notification carries the boundary STATE after
		// the move; the host decides whether anything changed, so a no-op
		// press costs the callback dispatch and one boolean compare, never a
		// re-measure. The shared notify reads the cursor's CURRENT visual
		// line index OFF THE MOVE'S OWN wrap map where the move built one
		// (pageScroll publishes it via lastPageVisualIndex) — the extra cost
		// over the move itself is O(1).
		if (kb.matches(data, "tui.editor.cursorUp")) {
			if (
				this.isOnFirstVisualLine() &&
				(this.isEditorEmpty() || this.historyIndex > -1 || this.state.cursorCol === 0)
			) {
				this.navigateHistory(-1);
			} else if (this.isOnFirstVisualLine()) {
				// Already at top - jump to start of line
				this.moveToLineStart();
			} else {
				this.moveCursor(-1, 0);
			}
			this.notifyVisualLineBoundary("navigation");
			return;
		}
		if (kb.matches(data, "tui.editor.cursorDown")) {
			if (this.historyIndex > -1 && this.isOnLastVisualLine()) {
				this.navigateHistory(1);
			} else if (this.isOnLastVisualLine()) {
				// Already at bottom - jump to end of line
				this.moveToLineEnd();
			} else {
				this.moveCursor(1, 0);
			}
			this.notifyVisualLineBoundary("navigation");
			return;
		}
		if (kb.matches(data, "tui.editor.cursorRight")) {
			this.moveCursor(0, 1);
			this.notifyVisualLineBoundary("navigation");
			return;
		}
		if (kb.matches(data, "tui.editor.cursorLeft")) {
			this.moveCursor(0, -1);
			this.notifyVisualLineBoundary("navigation");
			return;
		}

		// Page up/down - scroll by page and move cursor (the move publishes
		// its own wrap-map facts; the notify reuses them).
		if (kb.matches(data, "tui.editor.pageUp")) {
			this.pageScroll(-1);
			this.notifyVisualLineBoundary("navigation");
			return;
		}
		if (kb.matches(data, "tui.editor.pageDown")) {
			this.pageScroll(1);
			this.notifyVisualLineBoundary("navigation");
			return;
		}

		// Character jump mode triggers (X063: an armed jump REFUSES Down —
		// the admission flips with no cursor move; the same-hotkey cancel
		// flips it back. Both notify.)
		if (kb.matches(data, "tui.editor.jumpForward")) {
			this.jumpMode = this.jumpMode === "forward" ? null : "forward";
			this.notifyVisualLineBoundary("jump");
			return;
		}
		if (kb.matches(data, "tui.editor.jumpBackward")) {
			this.jumpMode = this.jumpMode === "backward" ? null : "backward";
			this.notifyVisualLineBoundary("jump");
			return;
		}

		// Shift+Space - insert regular space
		if (matchesKey(data, "shift+space")) {
			this.insertCharacter(" ");
			return;
		}

		const printable = decodePrintableKey(data);
		if (printable !== undefined) {
			this.insertCharacter(printable);
			return;
		}

		// Regular characters
		if (data.charCodeAt(0) >= 32) {
			this.insertCharacter(data);
		}
	}

	/** Layout lines for rows `start` to `end` of `layout`, with the cursor on row `cursorRow`. */
	private layoutRows(layout: VisualLayout, start: number, end: number, cursorRow: number): LayoutLine[] {
		const layoutLines: LayoutLine[] = [];
		for (let index = start; index < Math.min(end, layout.rows.length); index++) {
			const row = layout.rows[index]!;
			if (index !== cursorRow) {
				layoutLines.push({ text: row.text, hasCursor: false });
				continue;
			}
			// A cursor column outside the row (a provider may set one past the line end) is drawn at the row edge.
			const cursorPos = Math.max(0, Math.min(this.state.cursorCol - row.startCol, row.text.length));
			layoutLines.push({ text: row.text, hasCursor: true, cursorPos });
		}
		return layoutLines;
	}

	getText(): string {
		return this.state.lines.join("\n");
	}

	/**
	 * ONE pass over the raw document: expand every paste marker in
	 * document order, producing the expanded text AND the cursor mapping
	 * in the same walk (X045 robustness). The upstream multi-round
	 * replace re-scans the output of earlier rounds, so a paste whose
	 * CONTENT contains a literal marker string for a LATER paste id would
	 * be re-expanded — corrupting real text and desyncing the expanded
	 * cursor. Single-pass expansion never re-scans inserted content.
	 * @param text - the raw document (markers unexpanded).
	 * @param rawCursor - the raw cursor offset, or undefined for text-only.
	 * @returns the expanded text and (when rawCursor is given) the mapped
	 *   cursor: every marker before the cursor grows the offset by its
	 *   content delta; a cursor inside an atomic marker snaps to that
	 *   marker's end first.
	 */
	private expandPasteMarkersSinglePass(
		text: string,
		rawCursor?: number,
	): { text: string; cursor?: number } {
		let result = "";
		let lastIndex = 0;
		// The cursor mapping compares the RAW cursor against RAW marker
		// coordinates throughout and accumulates the expansion delta
		// separately — mixing expanded and raw coordinates (comparing an
		// already-expanded cursor against later raw marker ends) would
		// over-count markers the cursor never passed (X045).
		let delta = 0;
		let snappedCursor: number | undefined;
		for (const match of text.matchAll(PASTE_MARKER_REGEX)) {
			const content = this.pastes.get(Number.parseInt(match[1]!, 10));
			if (content === undefined) continue; // unknown id: leave the marker as-is
			const markerStart = match.index!;
			const markerEnd = markerStart + match[0].length;
			result += text.slice(lastIndex, markerStart) + content;
			if (rawCursor !== undefined && snappedCursor === undefined) {
				if (rawCursor >= markerEnd) {
					delta += content.length - match[0].length;
				} else if (rawCursor > markerStart) {
					// The cursor sits inside an atomic marker: snap to that
					// marker's EXPANDED end (marker start + the delta
					// accrued before it + the content length). Every later
					// marker lies beyond it, so this is the final cursor.
					snappedCursor = markerStart + delta + content.length;
				}
			}
			lastIndex = markerEnd;
		}
		result += text.slice(lastIndex);
		const cursor =
			rawCursor === undefined ? undefined : snappedCursor ?? rawCursor + delta;
		return { text: result, cursor };
	}

	/**
	 * Get text with paste markers expanded to their actual content.
	 * Use this when you need the full content (e.g., for external editor).
	 */
	getExpandedText(): string {
		return this.expandPasteMarkersSinglePass(this.state.lines.join("\n")).text;
	}

	/**
	 * The cursor offset mapped into getExpandedText()'s coordinate space
	 * (dsh-pi-tui divergence X045): every paste marker before the cursor
	 * grows the offset by its content length; a cursor inside an atomic
	 * marker snaps to that marker's end first. Pairs with
	 * getExpandedText() for draft HANDOFFS (seat transfers), where both
	 * the text and the cursor must survive marker expansion. Both use the
	 * SAME single-pass expansion, so they can never disagree about which
	 * markers expanded.
	 */
	getExpandedCursor(): number {
		let rawCursor = 0;
		for (let line = 0; line < this.state.cursorLine; line++) {
			rawCursor += (this.state.lines[line] ?? "").length + 1;
		}
		rawCursor += this.state.cursorCol;
		return this.expandPasteMarkersSinglePass(this.state.lines.join("\n"), rawCursor).cursor!;
	}

	getLines(): string[] {
		return [...this.state.lines];
	}

	getCursor(): { line: number; col: number } {
		return { line: this.state.cursorLine, col: this.state.cursorCol };
	}

	setText(text: string): void {
		this.cancelAutocomplete();
		this.lastAction = null;
		this.exitHistoryBrowsing();
		const normalized = this.normalizeText(text);
		// Push undo snapshot if content differs (makes programmatic changes undoable)
		if (this.getText() !== normalized) {
			this.pushUndoSnapshot();
		}
		this.pastes.clear();
		this.pasteCounter = 0;
		this.setTextInternal(normalized);
	}

	/**
	 * Set the cursor position without changing the document or firing onChange.
	 * Positions are clamped to a valid line and grapheme boundary so hosts can
	 * temporarily synchronize an editor before forwarding a key to it.
	 * (dsh-pi-tui divergence X022.)
	 */
	setCursor(cursor: { line: number; col: number }): void {
		const requestedLine = Number.isFinite(cursor.line) ? Math.floor(cursor.line) : 0;
		const line = Math.max(0, Math.min(requestedLine, this.state.lines.length - 1));
		const text = this.state.lines[line] ?? "";
		const requestedCol = Number.isFinite(cursor.col) ? Math.floor(cursor.col) : 0;
		const boundedCol = Math.max(0, Math.min(requestedCol, text.length));
		let col = 0;
		for (const segment of this.segment(text, "grapheme")) {
			if (segment.index >= boundedCol) break;
			const end = segment.index + segment.segment.length;
			if (boundedCol < end) break;
			col = end;
		}
		if (boundedCol === text.length) col = boundedCol;
		this.state.cursorLine = line;
		this.setCursorCol(col);
		this.scrollOffset = 0;
		this.notifyVisualLineBoundary("programmatic");
		this.tui.requestRender();
	}

	/**
	 * Replace the document and cursor atomically without changing editor
	 * transient state. Unlike setText(), this does not cancel autocomplete,
	 * leave history browsing, push an undo snapshot, clear paste markers, or
	 * fire onChange. Hosts use this narrow seam to stage a replacement-editor
	 * draft before forwarding one declined key through the normal editor path.
	 * (dsh-pi-tui divergence X023.)
	 */
	setTextAndCursor(text: string, cursor: { line: number; col: number }): void {
		this.installTextAndCursor(this.normalizeText(text), cursor);
	}

	/**
	 * Replace the WHOLE document and cursor as ONE real, undoable edit:
	 * cancel autocomplete/history browsing, push the pre-edit snapshot
	 * (document + paste registry), install the replacement (pruning paste
	 * entries whose markers vanished), and fire onChange. The host uses this
	 * for the composer preview image removal: unlike setTextAndCursor(), a
	 * following Undo restores exactly the removed text. (dsh-pi-tui
	 * divergence X064.)
	 */
	replaceTextUndoable(text: string, cursor: { line: number; col: number }): void {
		const normalized = this.normalizeText(text);
		if (normalized === this.getText()) {
			// Nothing to record: still place the cursor like a programmatic edit.
			this.installTextAndCursor(normalized, cursor);
			return;
		}
		this.cancelAutocomplete();
		this.lastAction = null;
		this.exitHistoryBrowsing();
		this.pushUndoSnapshot();
		this.installTextAndCursor(normalized, cursor);
		if (this.onChange) this.onChange(this.getText());
	}

	/** Install a normalized document + cursor and prune orphaned paste
	 *  entries. Deliberately does not push undo or fire onChange; the
	 *  callers own those semantics. */
	private installTextAndCursor(normalized: string, cursor: { line: number; col: number }): void {
		this.state.lines = normalized.split("\n");
		const requestedLine = Number.isFinite(cursor.line) ? Math.floor(cursor.line) : 0;
		const line = Math.max(0, Math.min(requestedLine, this.state.lines.length - 1));
		const textAtLine = this.state.lines[line] ?? "";
		const requestedCol = Number.isFinite(cursor.col) ? Math.floor(cursor.col) : 0;
		const boundedCol = Math.max(0, Math.min(requestedCol, textAtLine.length));
		let col = 0;
		for (const segment of this.segment(textAtLine, "grapheme")) {
			if (segment.index >= boundedCol) break;
			const end = segment.index + segment.segment.length;
			if (boundedCol < end) break;
			col = end;
		}
		if (boundedCol === textAtLine.length) col = boundedCol;
		this.state.cursorLine = line;
		this.setCursorCol(col);
		this.scrollOffset = 0;
		this.notifyVisualLineBoundary("programmatic");
		// The whole document is replaced: PRUNE the paste registry to the
		// markers that actually survive in the new text. Staged replacement
		// text (a plugin editor's document) otherwise leaves orphaned
		// multi-hundred-KB paste entries that can never be expanded again
		// (dsh-pi-tui divergence X023 tightening — neither "keep all" nor
		// "clear all": surviving markers keep their content, vanished ones
		// release theirs).
		const survivingPasteIds = new Set<number>();
		for (const match of normalized.matchAll(PASTE_MARKER_REGEX)) {
			survivingPasteIds.add(Number.parseInt(match[1]!, 10));
		}
		for (const pasteId of this.pastes.keys()) {
			if (!survivingPasteIds.has(pasteId)) this.pastes.delete(pasteId);
		}
		this.tui.requestRender();
	}

	/**
	 * Insert text at the current cursor position.
	 * Used for programmatic insertion (e.g., clipboard image markers).
	 * This is atomic for undo - single undo restores entire pre-insert state.
	 */
	insertTextAtCursor(text: string): void {
		if (!text) return;
		this.cancelAutocomplete();
		this.pushUndoSnapshot();
		this.lastAction = null;
		this.exitHistoryBrowsing();
		this.insertTextAtCursorInternal(text);
	}

	/**
	 * Normalize text for editor storage:
	 * - Normalize line endings (\r\n and \r -> \n)
	 * - Expand tabs to 4 spaces
	 */
	private normalizeText(text: string): string {
		return text.replace(/\r\n/g, "\n").replace(/\r/g, "\n").replace(/\t/g, "    ");
	}

	/**
	 * Internal text insertion at cursor. Handles single and multi-line text.
	 * Does not push undo snapshots or trigger autocomplete - caller is responsible.
	 * Normalizes line endings and calls onChange once at the end.
	 */
	private insertTextAtCursorInternal(text: string): void {
		if (!text) return;

		// Normalize line endings and tabs
		const normalized = this.normalizeText(text);
		const insertedLines = normalized.split("\n");

		const currentLine = this.state.lines[this.state.cursorLine] || "";
		const beforeCursor = currentLine.slice(0, this.state.cursorCol);
		const afterCursor = currentLine.slice(this.state.cursorCol);

		if (insertedLines.length === 1) {
			// Single line - insert at cursor position
			this.state.lines[this.state.cursorLine] = beforeCursor + normalized + afterCursor;
			this.setCursorCol(this.state.cursorCol + normalized.length);
		} else {
			// Multi-line insertion
			this.state.lines = [
				// All lines before current line
				...this.state.lines.slice(0, this.state.cursorLine),

				// The first inserted line merged with text before cursor
				beforeCursor + insertedLines[0],

				// All middle inserted lines
				...insertedLines.slice(1, -1),

				// The last inserted line with text after cursor
				insertedLines[insertedLines.length - 1] + afterCursor,

				// All lines after current line
				...this.state.lines.slice(this.state.cursorLine + 1),
			];

			this.state.cursorLine += insertedLines.length - 1;
			// Note: the old X003 divergence wrote a GRAPHEME COUNT here, but
			// cursorCol is a code-unit offset everywhere else in the editor
			// (line.slice(0, cursorCol) etc.) — a supplementary-plane
			// grapheme at the end of the last inserted line (ZWJ family
			// emoji, combining sequence) landed the cursor MID-grapheme and
			// the next keystroke split the surrogate pair. Upstream's
			// code-unit end is correct: the line end is always a grapheme
			// boundary. (dsh-pi-tui divergence X003 removed — see the
			// ledger.)
			this.setCursorCol((insertedLines[insertedLines.length - 1] || "").length);
		}

		if (this.onChange) {
			this.onChange(this.getText());
		}
	}

	// All the editor methods from before...
	private insertCharacter(char: string, skipUndoCoalescing?: boolean): void {
		this.exitHistoryBrowsing();

		// Undo coalescing (fish-style):
		// - Consecutive word chars coalesce into one undo unit
		// - Space captures state before itself (so undo removes space+following word together)
		// - Each space is separately undoable
		// Skip coalescing when called from atomic operations (e.g., handlePaste)
		if (!skipUndoCoalescing) {
			if (isWhitespaceChar(char) || this.lastAction !== "type-word") {
				this.pushUndoSnapshot();
			}
			this.lastAction = "type-word";
		}

		const line = this.state.lines[this.state.cursorLine] || "";

		const before = line.slice(0, this.state.cursorCol);
		const after = line.slice(this.state.cursorCol);

		this.state.lines[this.state.cursorLine] = before + char + after;
		this.setCursorCol(this.state.cursorCol + char.length);

		if (this.onChange) {
			this.onChange(this.getText());
		}

		// Check if we should trigger or update autocomplete
		if (!this.autocompleteState) {
			// Auto-trigger for "/" at the start of a line (slash commands)
			if (char === "/" && this.isAtStartOfMessage()) {
				this.tryTriggerAutocomplete();
			}
			// Auto-trigger for symbol-based completion like @, #, or provider triggers at token boundaries
			else if (this.autocompleteTriggerCharacters.includes(char)) {
				if (this.isInTriggerContext()) {
					this.tryTriggerAutocomplete();
				}
			}
			// Also auto-trigger when typing letters in a slash command or symbol completion context
			else if (/[a-zA-Z0-9.\-_]/.test(char) || cjkBreakRegex.test(char)) {
				const currentLine = this.state.lines[this.state.cursorLine] || "";
				const textBeforeCursor = currentLine.slice(0, this.state.cursorCol);
				// Check if we're in a slash command (with or without space for arguments)
				if (this.isInSlashCommandContext(textBeforeCursor)) {
					this.tryTriggerAutocomplete();
				}
				// Check if we're in a symbol-based completion context like @, #, or provider triggers
				else if (this.isInTriggerContext()) {
					this.tryTriggerAutocomplete();
				}
			}
		} else {
			this.updateAutocomplete();
		}
	}

	private handlePaste(pastedText: string): void {
		this.cancelAutocomplete();
		this.exitHistoryBrowsing();
		this.lastAction = null;

		this.pushUndoSnapshot();

		// Some terminals (e.g. tmux popups with extended-keys-format=csi-u) re-encode
		// control bytes inside bracketed paste as CSI-u Ctrl+<letter> sequences
		// (ESC [ <codepoint> ; 5 u). Decode those back to their literal byte so the
		// per-char filter below preserves newlines instead of stripping ESC and
		// leaking the printable tail (e.g. "[106;5u") into the editor.
		const decodedText = pastedText.replace(/\x1b\[(\d+);5u/g, (match, code) => {
			const cp = Number(code);
			if (cp >= 97 && cp <= 122) return String.fromCharCode(cp - 96);
			if (cp >= 65 && cp <= 90) return String.fromCharCode(cp - 64);
			return match;
		});

		// Clean the pasted text: normalize line endings, expand tabs
		const cleanText = this.normalizeText(decodedText);

		// Filter out non-printable characters except newlines
		let filteredText = cleanText
			.split("")
			.filter((char) => char === "\n" || char.charCodeAt(0) >= 32)
			.join("");

		// If pasting a file path (starts with /, ~, or .) and the character before
		// the cursor is a word character, prepend a space for better readability
		if (/^[/~.]/.test(filteredText)) {
			const currentLine = this.state.lines[this.state.cursorLine] || "";
			const charBeforeCursor = this.state.cursorCol > 0 ? currentLine[this.state.cursorCol - 1] : "";
			if (charBeforeCursor && /\w/.test(charBeforeCursor)) {
				filteredText = ` ${filteredText}`;
			}
		}

		// Split into lines to check for large paste
		const pastedLines = filteredText.split("\n");

		// Check if this is a large paste (> 10 lines or > 1000 characters)
		const totalChars = filteredText.length;
		if ((pastedLines.length > 10 || totalChars > 1000) && totalChars <= MAX_PASTE_STORED_CHARS) {
			// Store the paste and insert a marker
			this.pasteCounter++;
			const pasteId = this.pasteCounter;
			this.pastes.set(pasteId, filteredText);

			// Insert marker like "[paste #1 +123 lines]" or "[paste #1 1234 chars]"
			const marker =
				pastedLines.length > 10
					? `[paste #${pasteId} +${pastedLines.length} lines]`
					: `[paste #${pasteId} ${totalChars} chars]`;
			this.insertTextAtCursorInternal(marker);
			return;
		}

		if (pastedLines.length === 1) {
			// Single line - insert atomically (do not trigger autocomplete during paste)
			this.insertTextAtCursorInternal(filteredText);
			return;
		}

		// Multi-line paste - use direct state manipulation
		this.insertTextAtCursorInternal(filteredText);
	}

	private addNewLine(): void {
		this.cancelAutocomplete();
		this.exitHistoryBrowsing();
		this.lastAction = null;

		this.pushUndoSnapshot();

		const currentLine = this.state.lines[this.state.cursorLine] || "";

		const before = currentLine.slice(0, this.state.cursorCol);
		const after = currentLine.slice(this.state.cursorCol);

		// Split current line
		this.state.lines[this.state.cursorLine] = before;
		this.state.lines.splice(this.state.cursorLine + 1, 0, after);

		// Move cursor to start of new line
		this.state.cursorLine++;
		this.setCursorCol(0);

		if (this.onChange) {
			this.onChange(this.getText());
		}
	}

	private shouldSubmitOnBackslashEnter(data: string, kb: ReturnType<typeof getKeybindings>): boolean {
		if (this.disableSubmit) return false;
		if (!matchesKey(data, "enter")) return false;
		const submitKeys = kb.getKeys("tui.editor.submit");
		const hasShiftEnter = submitKeys.includes("shift+enter") || submitKeys.includes("shift+return");
		if (!hasShiftEnter) return false;

		const currentLine = this.state.lines[this.state.cursorLine] || "";
		return this.state.cursorCol > 0 && currentLine[this.state.cursorCol - 1] === "\\";
	}

	private submitValue(): void {
		this.cancelAutocomplete();
		this.removedTrigger = undefined;
		const result = this.expandPasteMarkersSinglePass(this.state.lines.join("\n")).text.trim();
		// Pre-clear admission (X075): a refused gesture must leave the live
		// draft/Undo/paste registry untouched — the business owner's own gate
		// runs too late, after this clear already destroyed the paste range and
		// the Undo history it could be retried from.
		if (this.onMaySubmit?.(result) === false) return;
		// Host hook: reserve the submitted text's resources BEFORE the clear can
		// retire the undo history. The returned release is the BRIDGE: it must
		// outlive the synchronous clear + onSubmit dispatch (the business owner
		// takes its own reservation there) and must never outlive this call
		// stack. A throwing hook aborts the submit before any clear.
		const release = this.onBeforeSubmitClear?.(result);
		try {
			this.clearDraftAfterSubmit();
			if (this.onSubmit) this.onSubmit(result);
		} finally {
			release?.();
		}
	}

	/**
	 * Clear the submitted draft and its Undo history WITHOUT firing onSubmit.
	 * Extracted from submitValue() so host-owned accelerated/plugin submission
	 * paths clear exactly like a normal Enter submit (dsh-pi-tui divergence
	 * X064): this retires the undoStack, while setText("") pushes another
	 * snapshot. The caller owns the submit event.
	 */
	clearDraftAfterSubmit(): void {
		this.cancelAutocomplete();
		this.removedTrigger = undefined;
		this.state = { lines: [""], cursorLine: 0, cursorCol: 0 };
		// The layout holds several times the text; a hidden editor would keep it until it renders again.
		this.visualLayout = undefined;
		this.pastes.clear();
		this.pasteCounter = 0;
		this.exitHistoryBrowsing();
		this.scrollOffset = 0;
		this.undoStack.clear();
		this.undoImageRefCounts.clear();
		this.pasteImagePlaceholders.clear();
		this.lastAction = null;
		// The Undo history is DEAD: the host releases its undo-retention leases
		// for this editor before any change observer can react to the empty
		// draft (X064).
		this.onUndoHistoryRetired?.();
		if (this.onChange) this.onChange("");
	}

	/**
	 * Every canonical draft-image placeholder still referenced by SOME Undo
	 * snapshot (raw document lines or stored paste bodies). This is the narrow
	 * observation seam the host bases its undo-retention leases on; it reports
	 * only canonical tokens and is O(1) — the per-snapshot reference counts are
	 * maintained incrementally, so normal editing never rescans paste bodies.
	 * (dsh-pi-tui divergence X064.)
	 */
	undoImagePlaceholders(): ReadonlySet<string> {
		return new Set(this.undoImageRefCounts.keys());
	}

	/**
	 * Retire one draft-image placeholder from the Undo snapshots after its
	 * retained bytes were evicted by the bounded undo-retention budget (X064).
	 * The occurrence is TRIMMED from every snapshot that contains it (raw text
	 * or stored paste body) instead of dropping the whole snapshot: the rest of
	 * that snapshot — including a newer still-retained image — stays undoable,
	 * while the evicted image can never be restored. Deliberately narrow: no
	 * generic UndoStack API is exposed, and the caller must have verified the
	 * placeholder is not in the live draft and has no in-flight submission pin.
	 */
	retireDraftImageFromUndo(placeholder: string): void {
		if (!placeholder.startsWith("[image #")) return;
		this.undoStack.transformSnapshots((snapshot) => {
			let changed = false;
			const lines = snapshot.state.lines.map((line) => {
				if (!line.includes(placeholder)) return line;
				changed = true;
				return line.replaceAll(placeholder, "");
			});
			let pastes = snapshot.pastes;
			for (const [id, body] of snapshot.pastes) {
				if (!body.includes(placeholder)) continue;
				if (!changed) {
					pastes = new Map(snapshot.pastes);
					changed = true;
				}
				pastes.set(id, body.replaceAll(placeholder, ""));
			}
			if (!changed) return snapshot;
			const cursorLine = snapshot.state.cursorLine;
			const cursorCol = Math.min(
				snapshot.state.cursorCol,
				lines[cursorLine]?.length ?? 0,
			);
			return {
				state: { ...snapshot.state, lines, cursorCol },
				pastes,
				pasteCounter: snapshot.pasteCounter,
			};
		});
		this.undoImageRefCounts.delete(placeholder);
	}

	/** Canonical placeholders inside one text slice (cheap substring precheck). */
	private static imagePlaceholdersIn(text: string): string[] {
		if (!text.includes("[image #")) return [];
		return text.match(DRAFT_IMAGE_PLACEHOLDER_REGEX) ?? [];
	}

	/** Union of the canonical placeholders one document references. */
	private documentImagePlaceholders(lines: readonly string[]): string[] {
		const found = new Set<string>();
		for (const line of lines) {
			for (const placeholder of Editor.imagePlaceholdersIn(line)) found.add(placeholder);
		}
		return [...found];
	}

	/** Union of the canonical placeholders a paste registry references. Only
	 *  bodies that CONTAIN a canonical token are cached, and the cache is
	 *  bounded and most-recently-used ordered, so ordinary large pastes and
	 *  retired paste bodies cannot accumulate here (X064). */
	private pasteRegistryImagePlaceholders(pastes: ReadonlyMap<number, string>): string[] {
		const found = new Set<string>();
		for (const [id, body] of pastes) {
			let placeholders: readonly string[];
			const cached = this.pasteImagePlaceholders.get(id);
			if (cached !== undefined && cached.body === body) {
				placeholders = cached.placeholders;
				// Move to the most-recently-used end.
				this.pasteImagePlaceholders.delete(id);
				this.pasteImagePlaceholders.set(id, cached);
			} else {
				placeholders = Editor.imagePlaceholdersIn(body);
				if (placeholders.length === 0) {
					this.pasteImagePlaceholders.delete(id);
				} else {
					this.pasteImagePlaceholders.set(id, { body, placeholders });
					while (this.pasteImagePlaceholders.size > MAX_PASTE_IMAGE_CACHE_ENTRIES) {
						const oldest = this.pasteImagePlaceholders.keys().next().value;
						if (oldest === undefined) break;
						this.pasteImagePlaceholders.delete(oldest);
					}
				}
			}
			for (const placeholder of placeholders) found.add(placeholder);
		}
		return [...found];
	}

	/** The image placeholders the CURRENT document + paste registry reference. */
	private liveImagePlaceholders(): string[] {
		return [
			...this.documentImagePlaceholders(this.state.lines),
			...this.pasteRegistryImagePlaceholders(this.pastes),
		];
	}

	private addUndoImageRefs(placeholders: readonly string[]): void {
		for (const placeholder of placeholders) {
			this.undoImageRefCounts.set(placeholder, (this.undoImageRefCounts.get(placeholder) ?? 0) + 1);
		}
	}

	private removeUndoImageRefs(placeholders: readonly string[]): void {
		for (const placeholder of placeholders) {
			const count = this.undoImageRefCounts.get(placeholder);
			if (count === undefined) continue;
			if (count <= 1) this.undoImageRefCounts.delete(placeholder);
			else this.undoImageRefCounts.set(placeholder, count - 1);
		}
	}

	private handleBackspace(): void {
		this.exitHistoryBrowsing();
		this.lastAction = null;

		if (this.state.cursorCol > 0) {
			this.pushUndoSnapshot();

			// Delete grapheme before cursor (handles emojis, combining characters, etc.)
			let line = this.state.lines[this.state.cursorLine] || "";
			const beforeCursor = line.slice(0, this.state.cursorCol);

			// Find the last grapheme in the text before cursor
			const graphemes = [...this.segment(beforeCursor, "grapheme")];
			const lastGrapheme = graphemes[graphemes.length - 1];
			const graphemeLength = lastGrapheme ? lastGrapheme.segment.length : 1;
			const isPastedSegmented = PASTE_MARKER_SINGLE.exec(lastGrapheme.segment);

			if (isPastedSegmented) {
				// This contains the id part e.g 4 from [paste #4 +123 lines]
				const targetId = Number(isPastedSegmented[1]);
				this.pastes.delete(targetId);
				this.pasteCounter--;

				// Shift registry entries down in ascending id order, independent
				// of marker order in the text ([paste #3] becomes [paste #2] when
				// [paste #1] is removed).
				const higherIds = [...this.pastes.keys()].filter((id) => id > targetId).sort((a, b) => a - b);
				for (const id of higherIds) {
					this.pastes.set(id - 1, this.pastes.get(id)!);
					this.pastes.delete(id);
				}

				// Renumber markers with ids greater than the removed one.
				this.state.lines = this.state.lines.map((line) =>
					line.replace(PASTE_MARKER_REGEX, (fullMatch, idGroup, suffixGroup) => {
						const x = Number(idGroup);
						if (x <= targetId) return fullMatch;
						return `[paste #${x - 1}${suffixGroup ?? ""}]`;
					}),
				);
			}

			line = this.state.lines[this.state.cursorLine] || "";

			const before = line.slice(0, this.state.cursorCol - graphemeLength);
			const after = line.slice(this.state.cursorCol);

			this.state.lines[this.state.cursorLine] = before + after;
			this.setCursorCol(this.state.cursorCol - graphemeLength);
		} else if (this.state.cursorLine > 0) {
			this.pushUndoSnapshot();

			// Merge with previous line
			const currentLine = this.state.lines[this.state.cursorLine] || "";
			const previousLine = this.state.lines[this.state.cursorLine - 1] || "";

			this.state.lines[this.state.cursorLine - 1] = previousLine + currentLine;
			this.state.lines.splice(this.state.cursorLine, 1);

			this.state.cursorLine--;
			this.setCursorCol(previousLine.length);
		}

		if (this.onChange) {
			this.onChange(this.getText());
		}

		// Update or re-trigger autocomplete after backspace
		if (this.autocompleteState) {
			this.updateAutocomplete();
		} else {
			// If autocomplete was cancelled (no matches), re-trigger if we're in a completable context
			const currentLine = this.state.lines[this.state.cursorLine] || "";
			const textBeforeCursor = currentLine.slice(0, this.state.cursorCol);
			// Slash command context
			if (this.isInSlashCommandContext(textBeforeCursor)) {
				this.tryTriggerAutocomplete();
			}
			// Symbol-based completion context like @, #, or provider triggers
			else if (this.isInTriggerContext()) {
				this.tryTriggerAutocomplete();
			}
		}
	}

	/**
	 * Set cursor column and clear preferredVisualCol.
	 * Use this for all non-vertical cursor movements to reset sticky column behavior.
	 */
	private setCursorCol(col: number): void {
		this.state.cursorCol = col;
		this.preferredVisualCol = null;
		this.snappedFromCursorCol = null;
	}

	/**
	 * Move cursor to a target visual line, applying sticky column logic.
	 * Shared by moveCursor() and pageScroll().
	 */
	private moveToVisualLine(layout: VisualLayout, currentVisualLine: number, targetVisualLine: number): void {
		const visualLines = layout.rows;
		const currentVL = visualLines[currentVisualLine];
		const targetVL = visualLines[targetVisualLine];
		if (!(currentVL && targetVL)) return;

		// When the cursor was snapped to a segment start, resolve the pre-snap
		// position against the VL it belongs to. This gives the correct visual
		// column even after a resize reshuffles VLs.
		let currentVisualCol: number;
		if (this.snappedFromCursorCol !== null) {
			const vlIndex = this.findVisualLineAt(layout, currentVL.logicalLine, this.snappedFromCursorCol);
			currentVisualCol = this.snappedFromCursorCol - visualLines[vlIndex].startCol;
		} else {
			currentVisualCol = this.state.cursorCol - currentVL.startCol;
		}

		// For non-last segments, clamp to length-1 to stay within the segment
		const isLastSourceSegment =
			currentVisualLine === visualLines.length - 1 ||
			visualLines[currentVisualLine + 1]?.logicalLine !== currentVL.logicalLine;
		const sourceMaxVisualCol = isLastSourceSegment ? currentVL.length : Math.max(0, currentVL.length - 1);

		const isLastTargetSegment =
			targetVisualLine === visualLines.length - 1 ||
			visualLines[targetVisualLine + 1]?.logicalLine !== targetVL.logicalLine;
		const targetMaxVisualCol = isLastTargetSegment ? targetVL.length : Math.max(0, targetVL.length - 1);

		const moveToVisualCol = this.computeVerticalMoveColumn(currentVisualCol, sourceMaxVisualCol, targetMaxVisualCol);

		// Set cursor position
		this.state.cursorLine = targetVL.logicalLine;
		const targetCol = targetVL.startCol + moveToVisualCol;
		const logicalLine = this.state.lines[targetVL.logicalLine] || "";
		this.state.cursorCol = Math.min(targetCol, logicalLine.length);

		// Snap cursor to atomic segment boundary (e.g. paste markers)
		// so the cursor never lands in the middle of a multi-grapheme unit.
		// Single-grapheme segments don't need snapping.
		const segments = [...this.segment(logicalLine, "grapheme")];
		for (const seg of segments) {
			if (seg.index > this.state.cursorCol) break;
			if (seg.segment.length <= 1) continue;
			if (this.state.cursorCol < seg.index + seg.segment.length) {
				const isContinuation = seg.index < targetVL.startCol;
				const isMovingDown = targetVisualLine > currentVisualLine;

				if (isContinuation && isMovingDown) {
					// The segment started on a previous visual line, and we
					// already visited it on the way down. Skip all remaining
					// continuation VLs and land on the first VL past it.
					const segEnd = seg.index + seg.segment.length;
					let next = targetVisualLine + 1;
					while (
						next < visualLines.length &&
						visualLines[next].logicalLine === targetVL.logicalLine &&
						visualLines[next].startCol < segEnd
					) {
						next++;
					}
					if (next < visualLines.length) {
						this.moveToVisualLine(layout, currentVisualLine, next);
						return;
					}
				}

				// Snap to the start of the segment so it gets highlighted.
				// Store the pre-snap position so the next vertical move can
				// resolve it to the correct visual column.
				this.snappedFromCursorCol = this.state.cursorCol;
				this.state.cursorCol = seg.index;
				return;
			}
		}

		// No snap occurred – we moved out of the atomic segment.
		this.snappedFromCursorCol = null;
	}

	/**
	 * Compute the target visual column for vertical cursor movement.
	 * Implements the sticky column decision table:
	 *
	 * | P | S | T | U | Scenario                                             | Set Preferred | Move To     |
	 * |---|---|---|---| ---------------------------------------------------- |---------------|-------------|
	 * | 0 | * | 0 | - | Start nav, target fits                               | null          | current     |
	 * | 0 | * | 1 | - | Start nav, target shorter                            | current       | target end  |
	 * | 1 | 0 | 0 | 0 | Clamped, target fits preferred                       | null          | preferred   |
	 * | 1 | 0 | 0 | 1 | Clamped, target longer but still can't fit preferred | keep          | target end  |
	 * | 1 | 0 | 1 | - | Clamped, target even shorter                         | keep          | target end  |
	 * | 1 | 1 | 0 | - | Rewrapped, target fits current                       | null          | current     |
	 * | 1 | 1 | 1 | - | Rewrapped, target shorter than current               | current       | target end  |
	 *
	 * Where:
	 * - P = preferred col is set
	 * - S = cursor in middle of source line (not clamped to end)
	 * - T = target line shorter than current visual col
	 * - U = target line shorter than preferred col
	 */
	private computeVerticalMoveColumn(
		currentVisualCol: number,
		sourceMaxVisualCol: number,
		targetMaxVisualCol: number,
	): number {
		const hasPreferred = this.preferredVisualCol !== null; // P
		const cursorInMiddle = currentVisualCol < sourceMaxVisualCol; // S
		const targetTooShort = targetMaxVisualCol < currentVisualCol; // T

		if (!hasPreferred || cursorInMiddle) {
			if (targetTooShort) {
				// Cases 2 and 7
				this.preferredVisualCol = currentVisualCol;
				return targetMaxVisualCol;
			}

			// Cases 1 and 6
			this.preferredVisualCol = null;
			return currentVisualCol;
		}

		const targetCantFitPreferred = targetMaxVisualCol < this.preferredVisualCol!; // U
		if (targetTooShort || targetCantFitPreferred) {
			// Cases 4 and 5
			return targetMaxVisualCol;
		}

		// Case 3
		const result = this.preferredVisualCol!;
		this.preferredVisualCol = null;
		return result;
	}

	private moveToLineStart(): void {
		this.lastAction = null;
		this.setCursorCol(0);
	}

	private moveToLineEnd(): void {
		this.lastAction = null;
		const currentLine = this.state.lines[this.state.cursorLine] || "";
		this.setCursorCol(currentLine.length);
	}

	private deleteToStartOfLine(): void {
		this.exitHistoryBrowsing();

		const currentLine = this.state.lines[this.state.cursorLine] || "";

		if (this.state.cursorCol > 0) {
			this.pushUndoSnapshot();

			// Calculate text to be deleted and save to kill ring (backward deletion = prepend)
			const deletedText = currentLine.slice(0, this.state.cursorCol);
			this.killRing.push(deletedText, { prepend: true, accumulate: this.lastAction === "kill" });
			this.lastAction = "kill";

			// Delete from start of line up to cursor
			this.state.lines[this.state.cursorLine] = currentLine.slice(this.state.cursorCol);
			this.setCursorCol(0);
		} else if (this.state.cursorLine > 0) {
			this.pushUndoSnapshot();

			// At start of line - merge with previous line, treating newline as deleted text
			this.killRing.push("\n", { prepend: true, accumulate: this.lastAction === "kill" });
			this.lastAction = "kill";

			const previousLine = this.state.lines[this.state.cursorLine - 1] || "";
			this.state.lines[this.state.cursorLine - 1] = previousLine + currentLine;
			this.state.lines.splice(this.state.cursorLine, 1);
			this.state.cursorLine--;
			this.setCursorCol(previousLine.length);
		}

		if (this.onChange) {
			this.onChange(this.getText());
		}
	}

	private deleteToEndOfLine(): void {
		this.exitHistoryBrowsing();

		const currentLine = this.state.lines[this.state.cursorLine] || "";

		if (this.state.cursorCol < currentLine.length) {
			this.pushUndoSnapshot();

			// Calculate text to be deleted and save to kill ring (forward deletion = append)
			const deletedText = currentLine.slice(this.state.cursorCol);
			this.killRing.push(deletedText, { prepend: false, accumulate: this.lastAction === "kill" });
			this.lastAction = "kill";

			// Delete from cursor to end of line
			this.state.lines[this.state.cursorLine] = currentLine.slice(0, this.state.cursorCol);
		} else if (this.state.cursorLine < this.state.lines.length - 1) {
			this.pushUndoSnapshot();

			// At end of line - merge with next line, treating newline as deleted text
			this.killRing.push("\n", { prepend: false, accumulate: this.lastAction === "kill" });
			this.lastAction = "kill";

			const nextLine = this.state.lines[this.state.cursorLine + 1] || "";
			this.state.lines[this.state.cursorLine] = currentLine + nextLine;
			this.state.lines.splice(this.state.cursorLine + 1, 1);
		}

		if (this.onChange) {
			this.onChange(this.getText());
		}
	}

	private deleteWordBackwards(): void {
		this.exitHistoryBrowsing();

		const currentLine = this.state.lines[this.state.cursorLine] || "";

		// If at start of line, behave like backspace at column 0 (merge with previous line)
		if (this.state.cursorCol === 0) {
			if (this.state.cursorLine > 0) {
				this.pushUndoSnapshot();

				// Treat newline as deleted text (backward deletion = prepend)
				this.killRing.push("\n", { prepend: true, accumulate: this.lastAction === "kill" });
				this.lastAction = "kill";

				const previousLine = this.state.lines[this.state.cursorLine - 1] || "";
				this.state.lines[this.state.cursorLine - 1] = previousLine + currentLine;
				this.state.lines.splice(this.state.cursorLine, 1);
				this.state.cursorLine--;
				this.setCursorCol(previousLine.length);
			}
		} else {
			this.pushUndoSnapshot();

			// Save lastAction before cursor movement (moveWordBackwards resets it)
			const wasKill = this.lastAction === "kill";

			const oldCursorCol = this.state.cursorCol;
			this.moveWordBackwards();
			const deleteFrom = this.state.cursorCol;
			this.setCursorCol(oldCursorCol);

			const deletedText = currentLine.slice(deleteFrom, this.state.cursorCol);
			this.killRing.push(deletedText, { prepend: true, accumulate: wasKill });
			this.lastAction = "kill";

			this.state.lines[this.state.cursorLine] =
				currentLine.slice(0, deleteFrom) + currentLine.slice(this.state.cursorCol);
			this.setCursorCol(deleteFrom);
		}

		if (this.onChange) {
			this.onChange(this.getText());
		}
	}

	private deleteWordForward(): void {
		this.exitHistoryBrowsing();

		const currentLine = this.state.lines[this.state.cursorLine] || "";

		// If at end of line, merge with next line (delete the newline)
		if (this.state.cursorCol >= currentLine.length) {
			if (this.state.cursorLine < this.state.lines.length - 1) {
				this.pushUndoSnapshot();

				// Treat newline as deleted text (forward deletion = append)
				this.killRing.push("\n", { prepend: false, accumulate: this.lastAction === "kill" });
				this.lastAction = "kill";

				const nextLine = this.state.lines[this.state.cursorLine + 1] || "";
				this.state.lines[this.state.cursorLine] = currentLine + nextLine;
				this.state.lines.splice(this.state.cursorLine + 1, 1);
			}
		} else {
			this.pushUndoSnapshot();

			// Save lastAction before cursor movement (moveWordForwards resets it)
			const wasKill = this.lastAction === "kill";

			const oldCursorCol = this.state.cursorCol;
			this.moveWordForwards();
			const deleteTo = this.state.cursorCol;
			this.setCursorCol(oldCursorCol);

			const deletedText = currentLine.slice(this.state.cursorCol, deleteTo);
			this.killRing.push(deletedText, { prepend: false, accumulate: wasKill });
			this.lastAction = "kill";

			this.state.lines[this.state.cursorLine] =
				currentLine.slice(0, this.state.cursorCol) + currentLine.slice(deleteTo);
		}

		if (this.onChange) {
			this.onChange(this.getText());
		}
	}

	private handleForwardDelete(): void {
		this.exitHistoryBrowsing();
		this.lastAction = null;

		const currentLine = this.state.lines[this.state.cursorLine] || "";

		if (this.state.cursorCol < currentLine.length) {
			this.pushUndoSnapshot();

			// Delete grapheme at cursor position (handles emojis, combining characters, etc.)
			const afterCursor = currentLine.slice(this.state.cursorCol);

			// Find the first grapheme at cursor
			const graphemes = [...this.segment(afterCursor, "grapheme")];
			const firstGrapheme = graphemes[0];
			const graphemeLength = firstGrapheme ? firstGrapheme.segment.length : 1;

			const before = currentLine.slice(0, this.state.cursorCol);
			const after = currentLine.slice(this.state.cursorCol + graphemeLength);
			this.state.lines[this.state.cursorLine] = before + after;
		} else if (this.state.cursorLine < this.state.lines.length - 1) {
			this.pushUndoSnapshot();

			// At end of line - merge with next line
			const nextLine = this.state.lines[this.state.cursorLine + 1] || "";
			this.state.lines[this.state.cursorLine] = currentLine + nextLine;
			this.state.lines.splice(this.state.cursorLine + 1, 1);
		}

		if (this.onChange) {
			this.onChange(this.getText());
		}

		// Update or re-trigger autocomplete after forward delete
		if (this.autocompleteState) {
			this.updateAutocomplete();
		} else {
			const currentLine = this.state.lines[this.state.cursorLine] || "";
			const textBeforeCursor = currentLine.slice(0, this.state.cursorCol);
			// Slash command context
			if (this.isInSlashCommandContext(textBeforeCursor)) {
				this.tryTriggerAutocomplete();
			}
			// Symbol-based completion context like @, #, or provider triggers
			else if (this.isInTriggerContext()) {
				this.tryTriggerAutocomplete();
			}
		}
	}

	/**
	 * The visual rows of the text at `width`. The last layout is returned while the text, width and paste ids are
	 * unchanged; otherwise it is rebuilt, wrapping only logical lines whose text it has not wrapped before.
	 */
	private getVisualLayout(width: number): VisualLayout {
		// An editor without lines shows one empty row, like an empty line.
		const lines = this.state.lines.length > 0 ? this.state.lines : [""];
		const pasteIds = this.validPasteIds();
		const previous = this.visualLayout;
		const reusable =
			previous?.width === width &&
			previous.pasteIds.size === pasteIds.size &&
			[...pasteIds].every((id) => previous.pasteIds.has(id));
		if (reusable && previous.lines.length === lines.length && previous.lines.every((line, i) => line === lines[i])) {
			return previous;
		}

		const chunks = new Map<string, TextChunk[]>();
		const rows: VisualLine[] = [];
		const firstRows: number[] = [];
		for (let i = 0; i < lines.length; i++) {
			const line = lines[i] || "";
			let lineChunks = chunks.get(line) ?? (reusable ? previous.chunks.get(line) : undefined);
			if (!lineChunks) {
				// A line that fits is one row; only longer lines are segmented and wrapped.
				lineChunks =
					visibleWidth(line) <= width
						? [{ text: line, startIndex: 0, endIndex: line.length }]
						: wordWrapLine(line, width, [...this.segment(line, "grapheme")]);
			}
			chunks.set(line, lineChunks);
			firstRows.push(rows.length);
			for (const chunk of lineChunks) {
				rows.push({
					logicalLine: i,
					startCol: chunk.startIndex,
					length: chunk.endIndex - chunk.startIndex,
					text: chunk.text,
				});
			}
		}

		this.visualLayout = { width, lines: [...lines], pasteIds, chunks, rows, firstRows };
		return this.visualLayout;
	}

	/**
	 * Find the visual line index that contains the given logical position.
	 */
	private findVisualLineAt(layout: VisualLayout, line: number, col: number): number {
		const visualLines = layout.rows;
		const first = layout.firstRows[line];
		if (first === undefined) return visualLines.length - 1;
		// Rows of a line are contiguous: a row holds the columns from its start to the next row's start, and the last
		// row also holds the end of the line. A column past the end (an autocomplete provider may return one) stays
		// on the line's last row.
		let row = first;
		while (visualLines[row + 1]?.logicalLine === line && visualLines[row + 1]!.startCol <= col) row++;
		return row;
	}

	/**
	 * Find the visual line index for the current cursor position.
	 */
	private findCurrentVisualLine(layout: VisualLayout): number {
		return this.findVisualLineAt(layout, this.state.cursorLine, this.state.cursorCol);
	}

	private moveCursor(deltaLine: number, deltaCol: number): void {
		this.lastAction = null;
		const layout = this.getVisualLayout(this.lastWidth);
		const visualLines = layout.rows;
		const currentVisualLine = this.findCurrentVisualLine(layout);

		if (deltaLine !== 0) {
			const targetVisualLine = currentVisualLine + deltaLine;

			if (targetVisualLine >= 0 && targetVisualLine < visualLines.length) {
				this.moveToVisualLine(layout, currentVisualLine, targetVisualLine);
			}
		}

		if (deltaCol !== 0) {
			const currentLine = this.state.lines[this.state.cursorLine] || "";

			if (deltaCol > 0) {
				// Moving right - move by one grapheme (handles emojis, combining characters, etc.)
				if (this.state.cursorCol < currentLine.length) {
					const afterCursor = currentLine.slice(this.state.cursorCol);
					const graphemes = [...this.segment(afterCursor, "grapheme")];
					const firstGrapheme = graphemes[0];
					this.setCursorCol(this.state.cursorCol + (firstGrapheme ? firstGrapheme.segment.length : 1));
				} else if (this.state.cursorLine < this.state.lines.length - 1) {
					// Wrap to start of next logical line
					this.state.cursorLine++;
					this.setCursorCol(0);
				} else {
					// At end of last line - can't move, but set preferredVisualCol for up/down navigation
					const currentVL = visualLines[currentVisualLine];
					if (currentVL) {
						this.preferredVisualCol = this.state.cursorCol - currentVL.startCol;
					}
				}
			} else {
				// Moving left - move by one grapheme (handles emojis, combining characters, etc.)
				if (this.state.cursorCol > 0) {
					const beforeCursor = currentLine.slice(0, this.state.cursorCol);
					const graphemes = [...this.segment(beforeCursor, "grapheme")];
					const lastGrapheme = graphemes[graphemes.length - 1];
					this.setCursorCol(this.state.cursorCol - (lastGrapheme ? lastGrapheme.segment.length : 1));
				} else if (this.state.cursorLine > 0) {
					// Wrap to end of previous logical line
					this.state.cursorLine--;
					const prevLine = this.state.lines[this.state.cursorLine] || "";
					this.setCursorCol(prevLine.length);
				}
			}
		}

		// X063: publish this move's own wrap-map facts for the host notify —
		// the shared notify consumes them instead of a second build (§9.3).
		this.lastCursorVisualLine = this.findVisualLineAt(layout, this.state.cursorLine, this.state.cursorCol);
		this.lastVisualLineCount = visualLines.length;
		// Keep an open autocomplete picker in sync with the new cursor
		// position: cursor movement changes the text before the cursor, so a
		// picker computed for the old position is stale. Re-query so it
		// refreshes — or closes when the new position yields no suggestions —
		// mirroring insertCharacter()/handleBackspace(). Without this, arrowing
		// left from `/cmd ` back into the command name leaves the argument
		// picker showing against a `/cmd` prefix (and a Tab there would
		// concatenate the stale suggestion onto the partial command name).
		if (this.autocompleteState) {
			this.updateAutocomplete();
		}
	}

	/**
	 * Scroll by a page (direction: -1 for up, 1 for down).
	 * Moves cursor by the page size while keeping it in bounds.
	 */
	private pageScroll(direction: -1 | 1): void {
		this.lastAction = null;
		const terminalRows = this.tui.terminal.rows;
		const pageSize = Math.max(5, Math.floor(terminalRows * 0.3));

		const layout = this.getVisualLayout(this.lastWidth);
		const currentVisualLine = this.findCurrentVisualLine(layout);
		const targetVisualLine = Math.max(0, Math.min(layout.rows.length - 1, currentVisualLine + direction * pageSize));

		this.moveToVisualLine(layout, currentVisualLine, targetVisualLine);
		// X063: publish the post-move boundary fact from THIS map — the
		// notify reads the published value instead of rebuilding (§9.3).
		this.lastVisualLineCount = layout.rows.length;
		this.lastCursorVisualLine = this.findVisualLineAt(layout, this.state.cursorLine, this.state.cursorCol);
	}

	private moveWordBackwards(): void {
		this.lastAction = null;
		const currentLine = this.state.lines[this.state.cursorLine] || "";

		// If at start of line, move to end of previous line
		if (this.state.cursorCol === 0) {
			if (this.state.cursorLine > 0) {
				this.state.cursorLine--;
				const prevLine = this.state.lines[this.state.cursorLine] || "";
				this.setCursorCol(prevLine.length);
			}
			return;
		}

		this.setCursorCol(
			findWordBackward(currentLine, this.state.cursorCol, {
				segment: (text) => this.segment(text, "word"),
				isAtomicSegment: isPasteMarker,
			}),
		);
	}

	/**
	 * Yank (paste) the most recent kill ring entry at cursor position.
	 */
	private yank(): void {
		if (this.killRing.length === 0) return;

		this.pushUndoSnapshot();

		const text = this.killRing.peek()!;
		this.insertYankedText(text);

		this.lastAction = "yank";
	}

	/**
	 * Cycle through kill ring (only works immediately after yank or yank-pop).
	 * Replaces the last yanked text with the previous entry in the ring.
	 */
	private yankPop(): void {
		// Only works if we just yanked and have more than one entry
		if (this.lastAction !== "yank" || this.killRing.length <= 1) return;

		this.pushUndoSnapshot();

		// Delete the previously yanked text (still at end of ring before rotation)
		this.deleteYankedText();

		// Rotate the ring: move end to front
		this.killRing.rotate();

		// Insert the new most recent entry (now at end after rotation)
		const text = this.killRing.peek()!;
		this.insertYankedText(text);

		this.lastAction = "yank";
	}

	/**
	 * Insert text at cursor position (used by yank operations).
	 */
	private insertYankedText(text: string): void {
		this.exitHistoryBrowsing();
		const lines = text.split("\n");

		if (lines.length === 1) {
			// Single line - insert at cursor
			const currentLine = this.state.lines[this.state.cursorLine] || "";
			const before = currentLine.slice(0, this.state.cursorCol);
			const after = currentLine.slice(this.state.cursorCol);
			this.state.lines[this.state.cursorLine] = before + text + after;
			this.setCursorCol(this.state.cursorCol + text.length);
		} else {
			// Multi-line insert
			const currentLine = this.state.lines[this.state.cursorLine] || "";
			const before = currentLine.slice(0, this.state.cursorCol);
			const after = currentLine.slice(this.state.cursorCol);

			// First line merges with text before cursor
			this.state.lines[this.state.cursorLine] = before + (lines[0] || "");

			// Insert middle lines
			for (let i = 1; i < lines.length - 1; i++) {
				this.state.lines.splice(this.state.cursorLine + i, 0, lines[i] || "");
			}

			// Last line merges with text after cursor
			const lastLineIndex = this.state.cursorLine + lines.length - 1;
			this.state.lines.splice(lastLineIndex, 0, (lines[lines.length - 1] || "") + after);

			// Update cursor position
			this.state.cursorLine = lastLineIndex;
			this.setCursorCol((lines[lines.length - 1] || "").length);
		}

		if (this.onChange) {
			this.onChange(this.getText());
		}
	}

	/**
	 * Delete the previously yanked text (used by yank-pop).
	 * The yanked text is derived from killRing[end] since it hasn't been rotated yet.
	 */
	private deleteYankedText(): void {
		const yankedText = this.killRing.peek();
		if (!yankedText) return;

		const yankLines = yankedText.split("\n");

		if (yankLines.length === 1) {
			// Single line - delete backward from cursor
			const currentLine = this.state.lines[this.state.cursorLine] || "";
			const deleteLen = yankedText.length;
			const before = currentLine.slice(0, this.state.cursorCol - deleteLen);
			const after = currentLine.slice(this.state.cursorCol);
			this.state.lines[this.state.cursorLine] = before + after;
			this.setCursorCol(this.state.cursorCol - deleteLen);
		} else {
			// Multi-line delete - cursor is at end of last yanked line
			const startLine = this.state.cursorLine - (yankLines.length - 1);
			const startCol = (this.state.lines[startLine] || "").length - (yankLines[0] || "").length;

			// Get text after cursor on current line
			const afterCursor = (this.state.lines[this.state.cursorLine] || "").slice(this.state.cursorCol);

			// Get text before yank start position
			const beforeYank = (this.state.lines[startLine] || "").slice(0, startCol);

			// Remove all lines from startLine to cursorLine and replace with merged line
			this.state.lines.splice(startLine, yankLines.length, beforeYank + afterCursor);

			// Update cursor
			this.state.cursorLine = startLine;
			this.setCursorCol(startCol);
		}

		if (this.onChange) {
			this.onChange(this.getText());
		}
	}

	private pushUndoSnapshot(): void {
		// Shallow-clone the mutable containers only: line strings and paste
		// bodies are immutable, so copying the ARRAY/MAP detaches the
		// snapshot completely. structuredClone would copy every line's text
		// AND every stored paste body on every edit — O(document) memory
		// churn per edit, exploding with multi-MB pastes. UndoStack.push
		// stores the snapshot as-is (no re-clone). (dsh-pi-tui divergence
		// X004B.)
		// The snapshot's image references are the CURRENT ones (the snapshot
		// just captured exactly this state); recorded incrementally so the
		// host observation stays O(1) and normal editing never rescans paste
		// bodies (X064).
		const placeholders = this.liveImagePlaceholders();
		const evicted = this.undoStack.push({
			state: {
				lines: [...this.state.lines],
				cursorLine: this.state.cursorLine,
				cursorCol: this.state.cursorCol,
			},
			pastes: new Map(this.pastes),
			pasteCounter: this.pasteCounter,
		});
		if (evicted) {
			this.removeUndoImageRefs([
				...this.documentImagePlaceholders(evicted.state.lines),
				...this.pasteRegistryImagePlaceholders(evicted.pastes),
			]);
		}
		this.addUndoImageRefs(placeholders);
	}

	private undo(): void {
		this.exitHistoryBrowsing();
		const snapshot = this.undoStack.pop();
		if (!snapshot) return;
		this.removedTrigger = undefined;
		this.visualLayout = undefined;
		this.removeUndoImageRefs([
			...this.documentImagePlaceholders(snapshot.state.lines),
			...this.pasteRegistryImagePlaceholders(snapshot.pastes),
		]);
		Object.assign(this.state, snapshot.state);
		// Re-copy the containers so the popped snapshot stays detached: the
		// live state mutates its lines array in place (splices), which must
		// never corrupt a snapshot that a later undo will restore.
		this.state.lines = [...snapshot.state.lines];
		this.pastes = new Map(snapshot.pastes);
		this.pasteCounter = snapshot.pasteCounter;
		this.lastAction = null;
		this.preferredVisualCol = null;
		if (this.onChange) {
			this.onChange(this.getText());
		}
	}

	/**
	 * Jump to the first occurrence of a character in the specified direction.
	 * Multi-line search. Case-sensitive. Skips the current cursor position.
	 */
	private jumpToChar(char: string, direction: "forward" | "backward"): void {
		this.lastAction = null;
		const isForward = direction === "forward";
		const lines = this.state.lines;

		const end = isForward ? lines.length : -1;
		const step = isForward ? 1 : -1;

		for (let lineIdx = this.state.cursorLine; lineIdx !== end; lineIdx += step) {
			const line = lines[lineIdx] || "";
			const isCurrentLine = lineIdx === this.state.cursorLine;

			// Current line: start after/before cursor; other lines: search full line
			const searchFrom = isCurrentLine
				? isForward
					? this.state.cursorCol + 1
					: this.state.cursorCol - 1
				: undefined;

			const idx = isForward ? line.indexOf(char, searchFrom) : line.lastIndexOf(char, searchFrom);

			if (idx !== -1) {
				this.state.cursorLine = lineIdx;
				this.setCursorCol(idx);
				return;
			}
		}
		// No match found - cursor stays in place
	}

	private moveWordForwards(): void {
		this.lastAction = null;
		const currentLine = this.state.lines[this.state.cursorLine] || "";

		// If at end of line, move to start of next line
		if (this.state.cursorCol >= currentLine.length) {
			if (this.state.cursorLine < this.state.lines.length - 1) {
				this.state.cursorLine++;
				this.setCursorCol(0);
			}
			return;
		}

		this.setCursorCol(
			findWordForward(currentLine, this.state.cursorCol, {
				segment: (text) => this.segment(text, "word"),
				isAtomicSegment: isPasteMarker,
			}),
		);
	}

	// Slash menu only allowed on the first line of the editor
	private isSlashMenuAllowed(): boolean {
		return this.state.cursorLine === 0;
	}

	// Helper method to check if cursor is at start of message (for slash command detection)
	private isAtStartOfMessage(): boolean {
		if (!this.isSlashMenuAllowed()) return false;
		const currentLine = this.state.lines[this.state.cursorLine] || "";
		const beforeCursor = currentLine.slice(0, this.state.cursorCol);
		return beforeCursor.trim() === "" || beforeCursor.trim() === "/";
	}

	private isInSlashCommandContext(textBeforeCursor: string): boolean {
		return this.isSlashMenuAllowed() && textBeforeCursor.trimStart().startsWith("/");
	}

	// A slash command name is being typed: "/mo", not "/model cla" or "/open /tm".
	private isInSlashCommandNameContext(textBeforeCursor: string): boolean {
		return this.isInSlashCommandContext(textBeforeCursor) && !textBeforeCursor.trimStart().includes(" ");
	}

	// Autocomplete methods
	/**
	 * Find the best autocomplete item index for the given prefix.
	 * Returns -1 if no match is found.
	 *
	 * Match priority:
	 * 1. Exact match (prefix === item.value) -> always selected
	 * 2. Prefix match -> first item whose value starts with prefix
	 * 3. No match -> -1 (keep default highlight)
	 *
	 * Matching is case-sensitive and checks item.value only.
	 */
	private getBestAutocompleteMatchIndex(items: Array<{ value: string; label: string }>, prefix: string): number {
		if (!prefix) return -1;

		let firstPrefixIndex = -1;

		for (let i = 0; i < items.length; i++) {
			const value = items[i]!.value;
			if (value === prefix) {
				return i; // Exact match always wins
			}
			if (firstPrefixIndex === -1 && value.startsWith(prefix)) {
				firstPrefixIndex = i;
			}
		}

		return firstPrefixIndex;
	}

	/**
	 * Select the layout for an autocomplete list. PROTECTED (dsh-pi-tui
	 * divergence X044): host editor subclasses can provide a context-specific
	 * layout without reaching private autocomplete state.
	 */
	protected getAutocompleteSelectListLayout(prefix: string): SelectListLayoutOptions | undefined {
		return prefix.startsWith("/") ? SLASH_COMMAND_SELECT_LIST_LAYOUT : undefined;
	}

	private createAutocompleteList(
		prefix: string,
		items: Array<{ value: string; label: string; description?: string }>,
	): SelectList {
		const layout = this.getAutocompleteSelectListLayout(prefix);
		const list = new SelectList(items, this.autocompleteMaxVisible, this.theme.selectList, layout);
		list.onSelect = (selected) => {
			if (!this.autocompleteProvider) return;
			const submitsCommand =
				this.autocompletePrefix.startsWith("/") &&
				this.isInSlashCommandNameContext(this.completionTextBeforeCursor());
			const prefix = this.currentAutocompletePrefix();
			if (prefix !== undefined) this.insertCompletion(selected, prefix);
			this.cancelAutocomplete();
			if (prefix !== undefined && submitsCommand) {
				if (this.disableSubmit) return;
				this.submitValue();
				return;
			}
			this.onChange?.(this.getText());
		};
		return list;
	}

	private tryTriggerAutocomplete(explicitTab: boolean = false): void {
		this.requestAutocomplete({ force: false, explicitTab });
	}

	private handleTabCompletion(): void {
		if (!this.autocompleteProvider) return;

		if (this.isInSlashCommandNameContext(this.completionTextBeforeCursor())) {
			this.handleSlashCommandCompletion();
		} else {
			this.forceFileAutocomplete(true);
		}
	}

	private handleSlashCommandCompletion(): void {
		this.requestAutocomplete({ force: false, explicitTab: true });
	}

	private forceFileAutocomplete(explicitTab: boolean = false): void {
		this.requestAutocomplete({ force: true, explicitTab });
	}

	/**
	 * Request an autocomplete round. PROTECTED (dsh-pi-tui divergence X044):
	 * a subclass (the host's TuiEditor) drives explicit/context-gated
	 * completion triggers through this seam — a private method forced the
	 * host into `as unknown as` casts that survive upstream signature
	 * changes at runtime instead of failing to compile.
	 */
	protected requestAutocomplete(options: { force: boolean; explicitTab: boolean }): void {
		if (!this.autocompleteProvider) return;

		if (options.force) {
			const view = this.completionView();
			const shouldTrigger =
				!this.autocompleteProvider.shouldTriggerFileCompletion ||
				this.autocompleteProvider.shouldTriggerFileCompletion(view.lines, this.state.cursorLine, view.cursorCol);
			if (!shouldTrigger) {
				return;
			}
		}

		this.cancelAutocompleteRequest();
		const startToken = ++this.autocompleteStartToken;

		const debounceMs = this.getAutocompleteDebounceMs(options);
		if (debounceMs > 0) {
			this.autocompleteDebounceTimer = setTimeout(() => {
				this.autocompleteDebounceTimer = undefined;
				void this.startAutocompleteRequest(startToken, options);
			}, debounceMs);
			return;
		}

		void this.startAutocompleteRequest(startToken, options);
	}

	private async startAutocompleteRequest(
		startToken: number,
		options: { force: boolean; explicitTab: boolean },
	): Promise<void> {
		// No serialization queue: the latest request wins. runAutocomplete
		// Request's requestId + text/cursor snapshot check rejects stale
		// results, so concurrent requests cannot clobber each other's UI —
		// the old task-chaining design stacked every request behind the
		// previous one, so an abort that never settled (a provider that
		// ignores the signal) stalled the whole chain forever.
		// (dsh-pi-tui divergence X005.)
		if (startToken !== this.autocompleteStartToken || !this.autocompleteProvider) {
			return;
		}

		const controller = new AbortController();
		this.autocompleteAbort = controller;
		const requestId = ++this.autocompleteRequestId;
		const snapshotText = this.getText();
		const snapshotLine = this.state.cursorLine;
		const snapshotCol = this.state.cursorCol;

		try {
			await this.runAutocompleteRequest(requestId, controller, snapshotText, snapshotLine, snapshotCol, options);
		} catch (error) {
			// A request aborted by newer input settles silently; anything
			// else must not take the editor down.
			if (!controller.signal.aborted) {
				console.error("autocomplete request failed", error);
			}
			// Only clear OUR controller: an older request's abort rejection can
			// land after a newer request already installed its own controller
			// (explicit-Tab/force path runs cancel + start in the same tick),
			// and clearing that reference would orphan the newer request.
			if (this.autocompleteAbort === controller) {
				this.autocompleteAbort = undefined;
			}
		}
	}

	private setAutocompleteTriggerCharacters(triggerCharacters: string[]): void {
		const next = [...DEFAULT_AUTOCOMPLETE_TRIGGER_CHARACTERS];
		for (const character of triggerCharacters) {
			if (character.length !== 1 || character === "/" || isWhitespaceChar(character) || next.includes(character)) {
				continue;
			}
			next.push(character);
		}
		this.autocompleteTriggerCharacters = next;
		this.autocompleteTriggerPattern = buildTriggerPattern(next);
		this.autocompleteDebouncePattern = buildDebouncePattern(next);
	}

	private getAutocompleteDebounceMs(options: { force: boolean; explicitTab: boolean }): number {
		if (options.explicitTab || options.force) {
			return 0;
		}

		return this.autocompleteDebouncePattern.test(this.completionTextBeforeCursor())
			? ATTACHMENT_AUTOCOMPLETE_DEBOUNCE_MS
			: 0;
	}

	/** True when the text before the cursor, with a removed trigger back in place, continues a symbol-based completion. */
	private isInTriggerContext(): boolean {
		return this.autocompleteTriggerPattern.test(this.completionTextBeforeCursor());
	}

	/** The text before the cursor as the provider sees it (completionView): every completion decision reads this. */
	private completionTextBeforeCursor(): string {
		const view = this.completionView();
		return (view.lines[this.state.cursorLine] ?? "").slice(0, view.cursorCol);
	}

	/**
	 * The lines and cursor column the provider sees: the editor's own, or, while the cursor is still in the token of a
	 * removed trigger, with that trigger back in place, so the provider sees the text it completed and continues there.
	 * Forgets the trigger once the token changed (an edit before it, the inserted text shortened, the cursor elsewhere).
	 */
	private completionView(): { lines: string[]; cursorCol: number; trigger?: RemovedTrigger } {
		const { lines, cursorLine, cursorCol } = this.state;
		const trigger = this.removedTrigger;
		if (!trigger) return { lines, cursorCol };
		const line = lines[cursorLine] ?? "";
		const token = line.slice(trigger.col, cursorCol);
		if (
			trigger.line !== cursorLine ||
			cursorCol < trigger.col ||
			!line.startsWith(trigger.before) ||
			!token.startsWith(trigger.inserted) ||
			!removedTriggerTokenRegex.test(token)
		) {
			this.removedTrigger = undefined;
			return { lines, cursorCol };
		}
		const viewLines = [...lines];
		viewLines[cursorLine] = trigger.before + trigger.trigger + line.slice(trigger.col);
		return { lines: viewLines, cursorCol: cursorCol + trigger.trigger.length, trigger };
	}

	/**
	 * Applies a completion item to the editor's text, given the `prefix` it replaces before the cursor. The provider
	 * works on completionView, so the editor maps its result back: a trigger the view put back that the provider left in
	 * place is removed again, and the item's own `trigger` (the `@` of a file search) is removed and remembered, so the
	 * text holds the plain value and completion still continues in it (completionView), e.g. inside an accepted
	 * directory.
	 */
	private insertCompletion(item: AutocompleteItem, prefix: string): void {
		if (!this.autocompleteProvider) return;
		this.pushUndoSnapshot();
		this.lastAction = null;
		const view = this.completionView();
		const cursorLine = this.state.cursorLine;
		const result = this.autocompleteProvider.applyCompletion(view.lines, cursorLine, view.cursorCol, item, prefix);
		this.state.lines = result.lines;
		this.state.cursorLine = result.cursorLine;
		this.setCursorCol(result.cursorCol);
		this.removedTrigger = undefined;

		// The provider replaces `prefix` before the cursor and keeps the rest of the line; a provider that rewrote more
		// leaves the editor nothing it can map back.
		let start = view.cursorCol - prefix.length;
		let line = result.lines[cursorLine] ?? "";
		let cursorCol = result.cursorCol;
		if (result.cursorLine !== cursorLine || start < 0 || !line.startsWith(view.lines[cursorLine]!.slice(0, start))) {
			return;
		}
		// A trigger the view put back before the replaced range is the editor's own, still in the provider's result.
		const shown = view.trigger;
		if (shown && shown.col < start) {
			line = line.slice(0, shown.col) + line.slice(shown.col + shown.trigger.length);
			start -= shown.trigger.length;
			cursorCol -= shown.trigger.length;
		}
		const trigger = item.trigger;
		if (
			trigger &&
			item.value.startsWith(trigger) &&
			line.startsWith(trigger, start) &&
			cursorCol >= start + trigger.length
		) {
			line = line.slice(0, start) + line.slice(start + trigger.length);
			cursorCol -= trigger.length;
			this.removedTrigger = {
				trigger,
				line: cursorLine,
				col: start,
				before: line.slice(0, start),
				// Without the space after a file, so a backspace back into it continues the completion as before.
				inserted: line.slice(start, Math.min(cursorCol, start + item.value.length - trigger.length)),
			};
		}
		this.state.lines[cursorLine] = line;
		this.setCursorCol(cursorCol);
	}

	private async runAutocompleteRequest(
		requestId: number,
		controller: AbortController,
		snapshotText: string,
		snapshotLine: number,
		snapshotCol: number,
		options: { force: boolean; explicitTab: boolean },
	): Promise<void> {
		if (!this.autocompleteProvider) return;

		const view = this.completionView();
		const suggestions = await this.autocompleteProvider.getSuggestions(
			view.lines,
			this.state.cursorLine,
			view.cursorCol,
			{
				signal: controller.signal,
				force: options.force,
			},
		);

		if (!this.isAutocompleteRequestCurrent(requestId, controller, snapshotText, snapshotLine, snapshotCol)) {
			return;
		}

		this.autocompleteAbort = undefined;

		if (!suggestions || !Array.isArray(suggestions.items) || suggestions.items.length === 0) {
			this.cancelAutocomplete();
			this.tui.requestRender();
			return;
		}

		if (options.force && options.explicitTab && suggestions.items.length === 1) {
			this.insertCompletion(suggestions.items[0]!, suggestions.prefix);
			if (this.onChange) this.onChange(this.getText());
			this.tui.requestRender();
			return;
		}

		this.applyAutocompleteSuggestions(suggestions, options.force ? "force" : "regular");
		this.tui.requestRender();
	}

	private isAutocompleteRequestCurrent(
		requestId: number,
		controller: AbortController,
		snapshotText: string,
		snapshotLine: number,
		snapshotCol: number,
	): boolean {
		return (
			!controller.signal.aborted &&
			requestId === this.autocompleteRequestId &&
			this.getText() === snapshotText &&
			this.state.cursorLine === snapshotLine &&
			this.state.cursorCol === snapshotCol
		);
	}

	private applyAutocompleteSuggestions(suggestions: AutocompleteSuggestions, state: "regular" | "force"): void {
		this.autocompletePrefix = suggestions.prefix;
		const view = this.completionView();
		const line = view.lines[this.state.cursorLine] ?? "";
		const start = view.cursorCol - suggestions.prefix.length;
		this.autocompleteToken = {
			line: this.state.cursorLine,
			start,
			before: line.slice(0, start),
			text: line.slice(start, view.cursorCol),
			prefix: suggestions.prefix,
		};
		this.autocompleteList = this.createAutocompleteList(suggestions.prefix, suggestions.items);

		const bestMatchIndex = this.getBestAutocompleteMatchIndex(suggestions.items, suggestions.prefix);
		if (bestMatchIndex >= 0) {
			this.autocompleteList.setSelectedIndex(bestMatchIndex);
		}

		// X063 (review R7-F2): the admission-relevant fact is the OPEN flip
		// (null → state refuses Down with no cursor move). A refresh while
		// the picker is already open changes NO admission fact — notifying
		// here would cost a wrap-map scan per keystroke for an event the
		// host would drop. Notify ONLY on the open transition.
		if (this.autocompleteState === null) {
			this.autocompleteState = state;
			this.notifyVisualLineBoundary("autocomplete");
		} else {
			this.autocompleteState = state;
		}
	}

	private cancelAutocompleteRequest(): void {
		this.autocompleteStartToken += 1;
		if (this.autocompleteDebounceTimer) {
			clearTimeout(this.autocompleteDebounceTimer);
			this.autocompleteDebounceTimer = undefined;
		}
		this.autocompleteAbort?.abort();
		this.autocompleteAbort = undefined;
	}

	private clearAutocompleteUi(): void {
		this.autocompleteState = null;
		this.autocompleteList = undefined;
		this.renderedAutocompleteList = undefined;
		this.mousePressedAutocompleteList = undefined;
		this.autocompletePrefix = "";
		this.autocompleteToken = undefined;
	}

	/**
	 * The prefix to apply the open list's item with: the list was computed for a token, and the text may have changed
	 * since (a key typed before the refreshed list arrived). The item replaces that token as it is now; with the stale
	 * prefix the provider would replace the wrong range (and a trigger put back by completionView would stay in the text).
	 * Undefined when the cursor left the token or the text before it changed.
	 */
	private currentAutocompletePrefix(): string | undefined {
		const token = this.autocompleteToken;
		if (!token || token.start < 0 || this.state.cursorLine !== token.line) return undefined;
		const view = this.completionView();
		const line = view.lines[token.line] ?? "";
		if (view.cursorCol < token.start || !line.startsWith(token.before)) return undefined;
		const text = line.slice(token.start, view.cursorCol);
		return text === token.text ? token.prefix : text;
	}

	/**
	 * Close any open autocomplete UI and abort the pending request.
	 * PROTECTED (dsh-pi-tui divergence X044): a subclass (the host's
	 * TuiEditor) cancels stale dropdowns on mode switches and Esc; same
	 * rationale as requestAutocomplete — the host must not reach internals
	 * through casts.
	 */
	protected cancelAutocomplete(): void {
		this.cancelAutocompleteRequest();
		const hadDropdown = this.autocompleteState !== null;
		this.clearAutocompleteUi();
		// X063: closing the dropdown flips the Down admission from refused to
		// admissible with NO cursor move and NO onChange — the host hint must
		// hear about it or it stays dark while Down works again.
		if (hadDropdown) this.notifyVisualLineBoundary("autocomplete");
	}

	/**
	 * Apply the currently selected autocomplete suggestion.
	 * Returns "none" if no completion was applied, "applied" if inserted without submitting,
	 * or "submit" if a slash command name was completed and should be submitted.
	 */
	protected confirmAutocomplete(): "none" | "applied" | "submit" {
		// Enter runs a slash command only from the command-name menu. Path and argument menus can also have a
		// "/" prefix ("look at /tmp/fi", "/open /tm"), so the prefix alone does not identify the menu. Read the
		// context before applying the completion: the completed "/model " already contains a space.
		const submitsCommand =
			this.autocompletePrefix.startsWith("/") && this.isInSlashCommandNameContext(this.completionTextBeforeCursor());
		const applied = this.applySelectedCompletion();
		if (applied === "none") {
			return "none";
		}
		// A stale list closed without a change: Enter is used up, the prompt is not sent.
		if (applied === "stale") {
			return "applied";
		}

		if (submitsCommand) {
			return "submit";
		}
		if (this.onChange) this.onChange(this.getText());
		return "applied";
	}

	/**
	 * Insert the selected autocomplete suggestion and close the menu. Returns "none" if nothing was selected, "stale" if
	 * the list no longer fits the text (closed without a change, see currentAutocompletePrefix).
	 */
	private applySelectedCompletion(): "applied" | "stale" | "none" {
		if (!this.autocompleteState || !this.autocompleteList || !this.autocompleteProvider) {
			return "none";
		}
		const selected = this.autocompleteList.getSelectedItem();
		if (!selected) {
			return "none";
		}

		const prefix = this.currentAutocompletePrefix();
		if (prefix !== undefined) this.insertCompletion(selected, prefix);
		this.cancelAutocomplete();
		return prefix === undefined ? "stale" : "applied";
	}

	public isShowingAutocomplete(): boolean {
		return this.autocompleteState !== null;
	}

	private updateAutocomplete(): void {
		if (!this.autocompleteState || !this.autocompleteProvider) return;
		this.requestAutocomplete({ force: this.autocompleteState === "force", explicitTab: false });
	}
}
