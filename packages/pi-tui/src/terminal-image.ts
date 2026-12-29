import { execSync } from "node:child_process";
import { homedir } from "node:os";
import { isAbsolute } from "node:path";
import { pathToFileURL } from "node:url";
import type { TerminalColorMode } from "./colors.ts";
import { visibleWidth } from "./utils.ts";

export type ImageProtocol = "kitty" | "iterm2" | null;

export interface TerminalCapabilities {
	images: ImageProtocol;
	trueColor: boolean;
	hyperlinks: boolean;
}

export interface CellDimensions {
	widthPx: number;
	heightPx: number;
}

export interface ImageDimensions {
	widthPx: number;
	heightPx: number;
}

export interface ImageRenderOptions {
	maxWidthCells?: number;
	maxHeightCells?: number;
	preserveAspectRatio?: boolean;
	/** Kitty image ID. If provided, reuses/replaces existing image with this ID. */
	imageId?: number;
	/** Whether Kitty should apply its default cursor movement after placement. */
	moveCursor?: boolean;
}

let cachedCapabilities: TerminalCapabilities | null = null;
let capabilityOverrides: Partial<TerminalCapabilities> = {};

// Default cell dimensions - updated by TUI when terminal responds to query
let cellDimensions: CellDimensions = { widthPx: 9, heightPx: 18 };

export function getCellDimensions(): CellDimensions {
	return cellDimensions;
}

export function setCellDimensions(dims: CellDimensions): void {
	cellDimensions = dims;
}

/**
 * Checks whether the attached tmux client forwards OSC 8 hyperlinks to the
 * outer terminal. tmux only re-emits them when its `client_termfeatures` lists
 * `hyperlinks`, and strips them otherwise. On any error fallbacks `false`.
 */
function probeTmuxHyperlinks(): boolean {
	try {
		const termfeatures = execSync("tmux display-message -p '#{client_termfeatures}'", {
			encoding: "utf8",
			timeout: 250,
			stdio: ["ignore", "pipe", "ignore"],
		});
		return termfeatures
			.split(",")
			.map((feature) => feature.trim())
			.includes("hyperlinks");
	} catch {
		return false;
	}
}

function detectCapabilitiesFromEnvironment(tmuxForwardsHyperlink: () => boolean): TerminalCapabilities {
	const termProgram = process.env.TERM_PROGRAM?.toLowerCase() || "";
	const terminalEmulator = process.env.TERMINAL_EMULATOR?.toLowerCase() || "";
	const term = process.env.TERM?.toLowerCase() || "";
	const colorTerm = process.env.COLORTERM?.toLowerCase() || "";
	const hasTrueColorHint = colorTerm === "truecolor" || colorTerm === "24bit" || term.endsWith("-direct");
	const isWindowsConsole = process.platform === "win32";

	// Emit OSC 8 hyperlinks only when tmux confirms it forwards.
	// Image protocols are unreliable under tmux, so leave `images: null`.
	if (process.env.TMUX || term.startsWith("tmux")) {
		return { images: null, trueColor: hasTrueColorHint, hyperlinks: tmuxForwardsHyperlink() };
	}

	// screen does not forward OSC 8 hyperlinks, so keep them off there. It also drops 24-bit color
	// unless its `truecolor` option is on, which an inherited COLORTERM cannot tell. PI_TRUE_COLOR=1
	// or the terminal.trueColor setting opts in.
	if (term.startsWith("screen")) {
		return { images: null, trueColor: term.endsWith("-direct"), hyperlinks: false };
	}

	// Herdr forwards OSC 8 hyperlinks and supports the Kitty graphics protocol. Check it before
	// outer-terminal detection because variables like KITTY_WINDOW_ID can leak into its panes.
	if (termProgram === "herdr") {
		return { images: "kitty", trueColor: hasTrueColorHint, hyperlinks: true };
	}

	if (termProgram === "rex") {
		return { images: "kitty", trueColor: true, hyperlinks: true };
	}

	// Orca supports Kitty graphics but only advertises it through ORCA_IMAGE_PROTOCOL. Require
	// both signals so Orca releases predating that advertisement keep the text fallback instead
	// of reserving image rows that nothing renders.
	if (termProgram === "orca" && process.env.ORCA_IMAGE_PROTOCOL === "kitty") {
		return { images: "kitty", trueColor: true, hyperlinks: true };
	}

	// Tern's terminal pane speaks the Kitty graphics protocol; classify it with
	// the other known Kitty-capable terminals so the main and alternate screens
	// and the host share ONE capability answer.
	if (process.env.KITTY_WINDOW_ID || termProgram === "kitty" || termProgram === "tern") {
		return { images: "kitty", trueColor: true, hyperlinks: true };
	}

	if (termProgram === "ghostty" || term.includes("ghostty") || process.env.GHOSTTY_RESOURCES_DIR) {
		return { images: "kitty", trueColor: true, hyperlinks: true };
	}

	if (process.env.WEZTERM_PANE || termProgram === "wezterm") {
		return { images: "kitty", trueColor: true, hyperlinks: true };
	}

	// Warp supports the Kitty graphics protocol and OSC 8 hyperlinks.
	if (termProgram === "warpterminal" || process.env.WARP_SESSION_ID || process.env.WARP_TERMINAL_SESSION_UUID) {
		return { images: "kitty", trueColor: true, hyperlinks: true };
	}

	if (process.env.ITERM_SESSION_ID || termProgram === "iterm.app") {
		return { images: "iterm2", trueColor: true, hyperlinks: true };
	}

	if (process.env.WT_SESSION) {
		return { images: null, trueColor: true, hyperlinks: true };
	}

	// Alacritty does not set TERM_PROGRAM. It sets TERM=alacritty when its terminfo entry is
	// installed (otherwise xterm-256color) and ALACRITTY_WINDOW_ID on Unix and macOS.
	const isAlacritty = termProgram === "alacritty" || term.startsWith("alacritty") || process.env.ALACRITTY_WINDOW_ID;
	if (isAlacritty || termProgram === "vscode" || termProgram === "zed") {
		return { images: null, trueColor: true, hyperlinks: true };
	}

	if (terminalEmulator === "jetbrains-jediterm") {
		return { images: null, trueColor: true, hyperlinks: false };
	}

	// Windows Terminal does not always set WT_SESSION, for example when it hosts
	// a cmd.exe launched directly from Win+R. Modern Windows consoles support
	// truecolor; keep hyperlinks off unless we positively detected support above.
	if (isWindowsConsole) {
		return { images: null, trueColor: true, hyperlinks: false };
	}

	// Unknown terminal: be conservative. OSC 8 is rendered invisibly as "just
	// text" on terminals that swallow it, which means the URL disappears from
	// the rendered output. Default to the legacy `text (url)` behavior unless we
	// have positively identified a hyperlink-capable terminal above.
	return { images: null, trueColor: hasTrueColorHint, hyperlinks: false };
}

function parseBooleanCapabilityOverride(value: string | undefined): boolean | undefined {
	return value === "1" ? true : value === "0" ? false : undefined;
}

export function detectCapabilities(tmuxForwardsHyperlink: () => boolean = probeTmuxHyperlinks): TerminalCapabilities {
	const hyperlinks = parseBooleanCapabilityOverride(process.env.PI_HYPERLINKS);
	const detected = detectCapabilitiesFromEnvironment(
		hyperlinks === undefined ? tmuxForwardsHyperlink : () => hyperlinks,
	);
	const imageProtocol = process.env.PI_IMAGE_PROTOCOL?.toLowerCase();
	const images =
		imageProtocol === "kitty" || imageProtocol === "iterm2"
			? imageProtocol
			: imageProtocol === "none" || imageProtocol === "0"
				? null
				: undefined;
	const trueColor = parseBooleanCapabilityOverride(process.env.PI_TRUE_COLOR);
	return {
		...detected,
		...(images !== undefined ? { images } : {}),
		...(trueColor !== undefined ? { trueColor } : {}),
		...(hyperlinks !== undefined ? { hyperlinks } : {}),
	};
}

export function getCapabilities(): TerminalCapabilities {
	if (!cachedCapabilities) {
		const hyperlinks = capabilityOverrides.hyperlinks;
		cachedCapabilities = {
			...detectCapabilities(hyperlinks === undefined ? undefined : () => hyperlinks),
			...capabilityOverrides,
		};
	}
	return cachedCapabilities;
}

export function getTerminalColorMode(capabilities: TerminalCapabilities = getCapabilities()): TerminalColorMode {
	return capabilities.trueColor ? "truecolor" : "256color";
}

export function resetCapabilitiesCache(): void {
	cachedCapabilities = null;
}

/** Override selected auto-detected capabilities. */
export function setCapabilityOverrides(overrides: Partial<TerminalCapabilities>): void {
	if (
		capabilityOverrides.images === overrides.images &&
		capabilityOverrides.trueColor === overrides.trueColor &&
		capabilityOverrides.hyperlinks === overrides.hyperlinks
	) {
		return;
	}
	capabilityOverrides = { ...overrides };
	cachedCapabilities = null;
}

/** Override the cached capabilities. Useful in tests to exercise both code paths. */
export function setCapabilities(caps: TerminalCapabilities): void {
	cachedCapabilities = caps;
}

const KITTY_PREFIX = "\x1b_G";
const ITERM2_PREFIX = "\x1b]1337;File=";

export interface KittyVirtualPlacementAnchor {
	/** The exact raw `a=p,U=1` APC sequence, byte-for-byte. */
	readonly sequence: string;
	readonly imageId: number;
	readonly placementId: number;
	readonly columns: number;
	readonly rows: number;
}

/** The Kitty Unicode placeholder base character (Supplementary PUA, plane 16). */
const KITTY_VIRTUAL_PLACEHOLDER = "\u{10eeee}";
/** The virtual backend's component bound; a larger placement is not a managed A image. */
const KITTY_VIRTUAL_MAX_CELLS = 297;

function positiveIntegerControl(controls: Readonly<Record<string, string>>, key: string): number | undefined {
	const value = controls[key];
	if (value === undefined || value === "") return undefined;
	const parsed = Number(value);
	return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
}

/**
 * Read one managed Unicode-placeholder placement anchor from a source line.
 *
 * This is a stateless parser for the virtual backend's ONE first-row anchor; it
 * does not synthesize geometry or touch the Native metadata table. A line whose
 * first Kitty APC is not exactly `a=p,U=1,q=2` with valid 1..297 `c`/`r` is not
 * a virtual anchor. The returned `sequence` is the exact source substring the
 * layout seam may move without rewriting any byte.
 */
export function getKittyVirtualPlacementAnchor(line: string): KittyVirtualPlacementAnchor | undefined {
	const start = line.indexOf(KITTY_PREFIX);
	if (start === -1) return undefined;
	const end = line.indexOf("\x1b\\", start + KITTY_PREFIX.length);
	if (end === -1) return undefined;
	const body = line.slice(start + KITTY_PREFIX.length, end);
	const separator = body.indexOf(";");
	if (separator === -1) return undefined;
	const controls: Record<string, string> = {};
	for (const part of body.slice(0, separator).split(",")) {
		const equals = part.indexOf("=");
		if (equals <= 0) continue;
		controls[part.slice(0, equals)] = part.slice(equals + 1);
	}
	if (controls.a !== "p" || controls.U !== "1" || controls.q !== "2") return undefined;
	const imageId = positiveIntegerControl(controls, "i");
	const placementId = positiveIntegerControl(controls, "p");
	const columns = positiveIntegerControl(controls, "c");
	const rows = positiveIntegerControl(controls, "r");
	if (imageId === undefined || placementId === undefined) return undefined;
	if (columns === undefined || rows === undefined) return undefined;
	if (columns > KITTY_VIRTUAL_MAX_CELLS || rows > KITTY_VIRTUAL_MAX_CELLS) return undefined;
	return { sequence: line.slice(start, end + 2), imageId, placementId, columns, rows };
}

/** The private provenance prefix of a managed virtual image anchor. */
export const MANAGED_KITTY_VIRTUAL_MARKER_PREFIX = "\x1b_pi:tmux-image:v1:i=";
const MANAGED_KITTY_VIRTUAL_MARKER_TERMINATOR = "\x1b\\";

export interface ManagedKittyVirtualMarker {
	/** The exact private marker APC, byte-for-byte. */
	readonly sequence: string;
	readonly imageId: number;
	readonly placementId: number;
}

/**
 * Read the private provenance marker at the start of a source line. The marker
 * is NOT a Kitty graphics command and is never written to a real terminal; it
 * only says that the adjacent `a=p,U=1` anchor was produced by the managed
 * component for the same Core handle. A malformed prefix returns undefined; the
 * layout caller treats a line that starts with the prefix but does not parse as
 * an implementation error and refuses to paint it.
 */
export function getManagedKittyVirtualMarker(line: string): ManagedKittyVirtualMarker | undefined {
	if (!line.startsWith(MANAGED_KITTY_VIRTUAL_MARKER_PREFIX)) return undefined;
	const end = line.indexOf(MANAGED_KITTY_VIRTUAL_MARKER_TERMINATOR, MANAGED_KITTY_VIRTUAL_MARKER_PREFIX.length);
	if (end === -1) return undefined;
	const match = /^(\d{1,10}),p=(\d{1,10})$/.exec(line.slice(MANAGED_KITTY_VIRTUAL_MARKER_PREFIX.length, end));
	if (match === null) return undefined;
	const imageId = Number(match[1]);
	const placementId = Number(match[2]);
	if (!Number.isSafeInteger(imageId) || imageId < 1 || imageId > 0xffffffff) return undefined;
	if (!Number.isSafeInteger(placementId) || placementId < 1 || placementId > 0xffffffff) return undefined;
	return { sequence: line.slice(0, end + 2), imageId, placementId };
}

/** Whether the line carries at least one real Unicode placeholder cell. */
export function isKittyVirtualPlaceholderLine(line: string): boolean {
	return line.includes(KITTY_VIRTUAL_PLACEHOLDER);
}

/**
 * Whether a placeholder row's own colors name the same image/placement as an
 * existing virtual anchor. This is a validation of EXISTING identity bytes, not
 * a geometry reconstruction: the anchor's `i`/`p` stay authoritative and the
 * row must already be a real placeholder line.
 */
export function matchesKittyVirtualPlaceholderIdentity(
	line: string,
	imageId: number,
	placementId: number,
): boolean {
	const foreground = /\x1b\[38;2;(\d{1,3});(\d{1,3});(\d{1,3})m/.exec(line);
	const underline = /\x1b\[58:2::(\d{1,3}):(\d{1,3}):(\d{1,3})m/.exec(line);
	if (foreground === null || underline === null) return false;
	const rgb = (match: RegExpExecArray): number =>
		((Number(match[1]) & 0xff) << 16) | ((Number(match[2]) & 0xff) << 8) | (Number(match[3]) & 0xff);
	return rgb(foreground) === (imageId & 0xffffff) && rgb(underline) === (placementId & 0xffffff);
}

export function isImageLine(line: string): boolean {
	// Fast path: sequence at line start (single-row images)
	if (line.startsWith(KITTY_PREFIX) || line.startsWith(ITERM2_PREFIX)) {
		return true;
	}
	// Slow path: sequence elsewhere (multi-row images have cursor-up prefix)
	return line.includes(KITTY_PREFIX) || line.includes(ITERM2_PREFIX);
}

/**
 * Cells covered by the image placement on an image line. Rows are relative to the line; columns are
 * absolute, with `endCol` exclusive and `Infinity` when the image width cannot be read.
 */
export interface ImageLineExtent {
	firstRow: number;
	lastRow: number;
	startCol: number;
	endCol: number;
}

/**
 * Return the cells an image line draws over. Kitty places the image at the line and extends it
 * downward; iTerm2 lines move the cursor up before drawing, so the image ends at the line.
 */
export function getImageLineExtent(line: string): ImageLineExtent | undefined {
	const kittyStart = line.indexOf(KITTY_PREFIX);
	if (kittyStart !== -1) {
		const controls = /\x1b_G([^;]*);/.exec(line)?.[1] ?? "";
		const columnValue = /(?:^|,)c=(\d+)(?:,|$)/.exec(controls)?.[1];
		const columns =
			columnValue === undefined
				? getRegisteredKittyImageMetadataFromControls(controls)?.columns
				: Number.parseInt(columnValue, 10);
		const startCol = visibleWidth(line.slice(0, kittyStart));
		const rows = getKittyImagePlacementRows(line) ?? 1;
		return { firstRow: 0, lastRow: rows - 1, startCol, endCol: startCol + (columns ?? Infinity) };
	}
	const iterm2Start = line.indexOf(ITERM2_PREFIX);
	if (iterm2Start === -1) return undefined;
	const before = line.slice(0, iterm2Start);
	const moveUp = /\x1b\[(\d+)A$/.exec(before);
	// Only a plain cell count is a known width; `auto`, pixel and percent widths depend on the image.
	const columnValue = /[;=]width=(\d+)[;:]/.exec(line.slice(iterm2Start))?.[1];
	// visibleWidth counts the cursor-up sequence as text, so measure only what precedes it.
	const startCol = visibleWidth(moveUp ? before.slice(0, moveUp.index) : before);
	return {
		firstRow: moveUp ? -Number.parseInt(moveUp[1]!, 10) : 0,
		lastRow: 0,
		startCol,
		endCol: startCol + (columnValue === undefined ? Infinity : Number.parseInt(columnValue, 10)),
	};
}

/** Remove Kitty and iTerm2 image sequences, including iTerm2's cursor-up prefix, keeping the text. */
export function stripImageSequences(line: string): string {
	return line.replace(/\x1b_G[^\x1b]*\x1b\\/g, "").replace(/(?:\x1b\[\d+A)?\x1b\]1337;File=[^\x07]*\x07/g, "");
}

/**
 * The real cell footprint one trusted SIXEL raster occupies (X072).
 *
 * `columns` is the width the raster really reserved (it may be NARROWER than
 * the granted box: a portrait image paints fewer columns), and `rows` is the
 * height a Screen must erase. Never derived from the requested ceiling.
 */
export interface SixelScreenFootprint {
	readonly columns: number;
	readonly rows: number;
}

/**
 * The ONE intra-process trust seam between the Client-local SIXEL owner and the
 * physical Screen (X072).
 *
 * A SIXEL DCS is a device command, not cell content: a Screen that sliced,
 * truncated or composited it as text would emit a corrupted command while
 * believing it painted a line. This port therefore answers exactly one
 * question — "is this EXACT string a raster the owner really encoded, and how
 * big is it?" — and refuses everything else. The owner registers only the
 * complete DCS its own encoder produced, so an arbitrary DCS arriving from a
 * component, a tool result or an extension is still ordinary (untrusted) text.
 *
 * The interface is deliberately not exported from the package root: the Host
 * derives the structural type from the screen constructor, so there is exactly
 * one definition and no second copy to drift.
 */
/**
 * One occurrence's inert candidate line, as the owner reports it (X072).
 *
 * `line` is an opaque, owner-registered marker the component emits instead of a
 * DCS. It has no device meaning, is never written to the terminal, and only an
 * EXACT registry lookup can resolve it; ordinary text that happens to share a
 * prefix is not a candidate.
 */
export interface SixelCandidateInfo {
	/** Stable per-occurrence identity, independent of raster deduplication. */
	readonly id: string;
	/** The occurrence's own safe text when no pixels are granted this frame. */
	readonly fallback: string;
	/** Conservative layout reserve (cell rows) before a raster exists. */
	readonly layoutRows: number;
}

/**
 * One visible block in the frame the Screen is about to write.
 *
 * `cropTopRows` is the part of the block above the clip, `visibleRows` the part
 * the clip allows, and `physicalRow` the row it will occupy — the Screen's
 * bottom-up priority input. It is a short-lived FRAME demand, not a mirror.
 */
export interface SixelVisibleCandidate {
	readonly line: string;
	readonly cropTopRows: number;
	readonly visibleRows: number;
	readonly physicalRow: number;
}

/** One raster the physical Screen still shows after a completed write. */
export interface SixelFrameRaster {
	/** The occurrence identity that painted it (a DCS can be shared). */
	readonly line: string;
	/** The exact trusted DCS still present on that screen. */
	readonly dcs: string;
	readonly cropTopRows: number;
	readonly visibleRows: number;
	/** True when THIS frame wrote the DCS; false when a diff kept old pixels. */
	readonly emitted: boolean;
}

export interface SixelScreenPort {
	/**
	 * Metadata for a registered, internally encoded complete DCS, or
	 * `undefined` for every other line. Schedules no terminal work.
	 */
	footprint(line: string): SixelScreenFootprint | undefined;
	/**
	 * An ALREADY READY re-encoded variant of this line's own source, cropped to
	 * the visible window, or `undefined` when that variant is not ready yet.
	 *
	 * `cropTopRows` and `visibleRows` are whole cell rows and are bounded by the
	 * line's own registered footprint. A missing variant is scheduled exactly
	 * once by the Client owner, which repaints when it settles; the Screen must
	 * paint NOTHING for that anchor this frame rather than clipping the DCS
	 * string or reusing an older crop.
	 */
	crop(line: string, cropTopRows: number, visibleRows: number): string | undefined;
	/**
	 * The exact candidate a component emitted, or `undefined` for ordinary text.
	 * An exact identity lookup only: never a syntax/prefix test.
	 */
	candidate(line: string): SixelCandidateInfo | undefined;
	/**
	 * Authorize the occurrences this frame's final layout really shows, within
	 * the owner's hard budget. Returns true when the grant set changed and the
	 * frame must be recomposed once before writing.
	 *
	 * `screen` is the live Screen object; a stale or inactive screen is ignored.
	 */
	reconcileVisible(screen: object, demands: readonly SixelVisibleCandidate[]): boolean;
	/**
	 * The exact trusted DCS for one visible candidate window, or `undefined`
	 * while it is not ready. The ONLY token→DCS exit; never starts work.
	 */
	materialize(line: string, cropTopRows: number, visibleRows: number): string | undefined;
	/**
	 * Called after the Screen really wrote a complete frame and committed its
	 * own bookkeeping. `retained` is every raster the physical screen still
	 * shows (written this frame or kept by the diff). The owner releases every
	 * record not retained, then schedules encodes for granted-but-unready
	 * occurrences. A no-write frame must not call this with an empty set.
	 */
	framePainted(screen: object, retained: readonly SixelFrameRaster[]): void;
}

/**
 * Generate a random image ID in [1, 0x7fffffff] for Kitty graphics protocol.
 * Uses random IDs to avoid collisions between different module instances
 * (e.g., main app vs extensions).
 */
export function allocateImageId(): number {
	// Konsole parses Kitty graphics keys as signed 32-bit integers. Larger IDs read as 0, so the image
	// is never stored and `d=I` deletes every such placement (#12548).
	return Math.floor(Math.random() * 0x7fffffff) + 1;
}

export function encodeKitty(
	base64Data: string,
	options: {
		columns?: number;
		rows?: number;
		imageId?: number;
		/** Whether Kitty should apply its default cursor movement after placement. Default: true. */
		moveCursor?: boolean;
	} = {},
): string {
	const CHUNK_SIZE = 4096;

	const params: string[] = ["a=T", "f=100", "q=2"];

	if (options.moveCursor === false) params.push("C=1");
	if (options.columns) params.push(`c=${options.columns}`);
	if (options.rows) params.push(`r=${options.rows}`);
	if (options.imageId) params.push(`i=${options.imageId}`);

	if (base64Data.length <= CHUNK_SIZE) {
		return `\x1b_G${params.join(",")};${base64Data}\x1b\\`;
	}

	const chunks: string[] = [];
	let offset = 0;
	let isFirst = true;

	while (offset < base64Data.length) {
		const chunk = base64Data.slice(offset, offset + CHUNK_SIZE);
		const isLast = offset + CHUNK_SIZE >= base64Data.length;

		if (isFirst) {
			chunks.push(`\x1b_G${params.join(",")},m=1;${chunk}\x1b\\`);
			isFirst = false;
		} else if (isLast) {
			chunks.push(`\x1b_Gm=0;${chunk}\x1b\\`);
		} else {
			chunks.push(`\x1b_Gm=1;${chunk}\x1b\\`);
		}

		offset += CHUNK_SIZE;
	}

	return chunks.join("");
}

/**
 * Delete a Kitty graphics image by ID.
 * Uses uppercase 'I' to also free the image data.
 */
export function deleteKittyImage(imageId: number): string {
	return `\x1b_Ga=d,d=I,i=${imageId},q=2\x1b\\`;
}

/**
 * Delete Kitty image placements while keeping the uploaded image data resident
 * (lowercase `d=i`).
 *
 * With a `placementId`, ONLY that placement is removed (the protocol contract:
 * `a=d,d=i,i=<id>,p=<placement>`). Without one, every placement of the image
 * id is removed — still data-retaining, so it is never a destructive delete.
 *
 * The Screen uses this when a line yields only for a frame — a visible overlay
 * preemption (X077) — so the block can be placed again without a new
 * transmission and an image the Screen does not own never loses its data.
 */
export function deleteKittyImagePlacement(imageId: number, placementId?: number): string {
	return `\x1b_Ga=d,d=i,i=${imageId}${placementId === undefined ? "" : `,p=${placementId}`},q=2\x1b\\`;
}

/**
 * Delete all visible Kitty graphics images.
 * Uses uppercase 'A' to also free the image data.
 */
export function deleteAllKittyImages(): string {
	return "\x1b_Ga=d,d=A,q=2\x1b\\";
}

/** Delete all visible Kitty placements while retaining their uploaded image data. */
export function deleteAllKittyPlacements(): string {
	return "\x1b_Ga=d,d=a,q=2\x1b\\";
}

export function encodeITerm2(
	base64Data: string,
	options: {
		width?: number | string;
		height?: number | string;
		name?: string;
		preserveAspectRatio?: boolean;
		inline?: boolean;
	} = {},
): string {
	const params: string[] = [
		`inline=${options.inline !== false ? 1 : 0}`,
		`size=${Buffer.byteLength(base64Data, "base64")}`,
	];

	if (options.width !== undefined) params.push(`width=${options.width}`);
	if (options.height !== undefined) params.push(`height=${options.height}`);
	if (options.name) {
		const nameBase64 = Buffer.from(options.name).toString("base64");
		params.push(`name=${nameBase64}`);
	}
	if (options.preserveAspectRatio === false) {
		params.push("preserveAspectRatio=0");
	}

	return `\x1b]1337;File=${params.join(";")}:${base64Data}\x07`;
}

export interface ImageCellSize {
	columns: number;
	rows: number;
}

export interface KittyImageMetadata extends ImageCellSize {
	imageId: number;
	widthPx: number;
	heightPx: number;
}

interface RegisteredKittyImageMetadata extends KittyImageMetadata {
	transmissionGeneration: number;
}

export interface KittyImagePlacement {
	imageId: number;
	transmissionGeneration: number;
	transmissionBytes: number;
	estimatedDecodedBytes: number;
	rows: number;
	sequence: string;
	replacementLine: string;
}

const kittyImageMetadata = new Map<number, RegisteredKittyImageMetadata>();
let kittyTransmissionGeneration = 0;
// Tallest registered image. Bounds backward searches for image lines above a
// viewport: no image line further up than this can reach into it.
let maxKittyImageRows = 0;

export function registerKittyImageMetadata(metadata: KittyImageMetadata): void {
	kittyTransmissionGeneration += 1;
	maxKittyImageRows = Math.max(maxKittyImageRows, metadata.rows);
	kittyImageMetadata.delete(metadata.imageId);
	kittyImageMetadata.set(metadata.imageId, { ...metadata, transmissionGeneration: kittyTransmissionGeneration });
	if (kittyImageMetadata.size > 1000) {
		const oldestImageId = kittyImageMetadata.keys().next().value;
		if (oldestImageId !== undefined) kittyImageMetadata.delete(oldestImageId);
	}
}

/** Return the row height of the tallest Kitty image registered so far. */
export function getMaxKittyImageRows(): number {
	return maxKittyImageRows;
}

function getRegisteredKittyImageMetadataFromControls(controls: string): RegisteredKittyImageMetadata | undefined {
	const imageId = /(?:^|,)i=(\d+)(?:,|$)/.exec(controls)?.[1];
	return imageId === undefined ? undefined : kittyImageMetadata.get(Number.parseInt(imageId, 10));
}

function getRegisteredKittyImageMetadata(line: string): RegisteredKittyImageMetadata | undefined {
	const controls = /\x1b_G([^;]*);/.exec(line)?.[1];
	return controls === undefined ? undefined : getRegisteredKittyImageMetadataFromControls(controls);
}

function getExplicitKittyImageRows(controls: string): number | undefined {
	const value = /(?:^|,)r=(\d+)(?:,|$)/.exec(controls)?.[1];
	if (value === undefined) return undefined;
	const rows = Number.parseInt(value, 10);
	return rows > 0 ? rows : undefined;
}

function getKittyImageRowsFromControls(controls: string, fallbackRows: number): number {
	return getExplicitKittyImageRows(controls) ?? fallbackRows;
}

export function getKittyImageMetadata(line: string): KittyImageMetadata | undefined {
	const metadata = getRegisteredKittyImageMetadata(line);
	if (!metadata) return undefined;
	return {
		imageId: metadata.imageId,
		columns: metadata.columns,
		rows: metadata.rows,
		widthPx: metadata.widthPx,
		heightPx: metadata.heightPx,
	};
}

const KITTY_PLACEMENT_CONTROL_KEYS = new Set([
	"i",
	"p",
	"x",
	"y",
	"w",
	"h",
	"X",
	"Y",
	"c",
	"r",
	"C",
	"U",
	"z",
	"P",
	"Q",
	"H",
	"V",
]);

/** Read the number of rows covered by an image placement without scanning its payload. */
export function getKittyImagePlacementRows(line: string): number | undefined {
	const controls = /\x1b_G([^;]*);/.exec(line)?.[1];
	if (controls === undefined) return undefined;
	const explicitRows = getExplicitKittyImageRows(controls);
	if (explicitRows !== undefined) return explicitRows;
	return getRegisteredKittyImageMetadataFromControls(controls)?.rows;
}

/** Build a placement-only command for an image line emitted by {@link renderImage}. */
export function getKittyImagePlacement(line: string): KittyImagePlacement | undefined {
	const match = /\x1b_G([^;]*);/.exec(line);
	if (!match) return undefined;
	const metadata = getRegisteredKittyImageMetadataFromControls(match[1]);
	if (!metadata) return undefined;

	let commandStart = match.index;
	let commandControls = match[1];
	let transmissionEnd: number;
	while (true) {
		const terminator = line.indexOf("\x1b\\", commandStart + KITTY_PREFIX.length);
		if (terminator === -1) return undefined;
		transmissionEnd = terminator + 2;
		if (!/(?:^|,)m=1(?:,|$)/.test(commandControls)) break;
		commandStart = transmissionEnd;
		if (!line.startsWith(KITTY_PREFIX, commandStart)) return undefined;
		const controlsEnd = line.indexOf(";", commandStart + KITTY_PREFIX.length);
		if (controlsEnd === -1) return undefined;
		commandControls = line.slice(commandStart + KITTY_PREFIX.length, controlsEnd);
	}

	const controls = match[1]
		.split(",")
		.filter((control) => KITTY_PLACEMENT_CONTROL_KEYS.has(control.split("=", 1)[0] ?? ""));
	const sequence = `\x1b_Ga=p,q=2,${controls.join(",")}\x1b\\`;
	return {
		imageId: metadata.imageId,
		transmissionGeneration: metadata.transmissionGeneration,
		transmissionBytes: transmissionEnd - match.index,
		estimatedDecodedBytes: metadata.widthPx * metadata.heightPx * 4,
		rows: getKittyImageRowsFromControls(match[1], metadata.rows),
		sequence,
		replacementLine: `${line.slice(0, match.index)}${sequence}${line.slice(transmissionEnd)}`,
	};
}

export function cropKittyImageLine(line: string, hiddenRows: number, visibleRows: number): string {
	const metadata = getKittyImageMetadata(line);
	const match = /\x1b_G([^;]*);/.exec(line);
	if (!metadata || !match || hiddenRows < 0 || hiddenRows >= metadata.rows || visibleRows <= 0) return line;
	const croppedRows = Math.min(visibleRows, metadata.rows - hiddenRows);
	if (hiddenRows === 0 && croppedRows === metadata.rows) return line;
	const sourceY = Math.floor((metadata.heightPx * hiddenRows) / metadata.rows);
	const sourceEnd = Math.ceil((metadata.heightPx * (hiddenRows + croppedRows)) / metadata.rows);
	const sourceHeight = Math.max(1, Math.min(metadata.heightPx, sourceEnd) - sourceY);
	const controls = match[1].split(",").filter((control) => !/^[yhr]=/.test(control));
	controls.push(`y=${sourceY}`, `h=${sourceHeight}`, `r=${croppedRows}`);
	return `${line.slice(0, match.index)}\x1b_G${controls.join(",")};${line.slice(match.index + match[0].length)}`;
}

function chooseLessDistortedCellCount(upperCount: number, idealCount: number): number {
	if (upperCount <= 1) return upperCount;

	const lowerCount = upperCount - 1;
	const upperDistortion = Math.max(upperCount / idealCount, idealCount / upperCount);
	const lowerDistortion = Math.max(lowerCount / idealCount, idealCount / lowerCount);
	return lowerDistortion < upperDistortion ? lowerCount : upperCount;
}

export function calculateImageCellSize(
	imageDimensions: ImageDimensions,
	maxWidthCells: number,
	maxHeightCells?: number,
	cellDimensions: CellDimensions = { widthPx: 9, heightPx: 18 },
	optimizeAspectRatio = false,
): ImageCellSize {
	const maxWidth = Math.max(1, Math.floor(maxWidthCells));
	const maxHeight = maxHeightCells === undefined ? undefined : Math.max(1, Math.floor(maxHeightCells));
	const imageWidth = Math.max(1, imageDimensions.widthPx);
	const imageHeight = Math.max(1, imageDimensions.heightPx);

	const widthScale = (maxWidth * cellDimensions.widthPx) / imageWidth;
	const heightScale = maxHeight === undefined ? widthScale : (maxHeight * cellDimensions.heightPx) / imageHeight;
	const scale = Math.min(widthScale, heightScale);

	const scaledWidthPx = imageWidth * scale;
	const scaledHeightPx = imageHeight * scale;
	let columns = Math.max(1, Math.min(maxWidth, Math.ceil(scaledWidthPx / cellDimensions.widthPx)));
	const heightRows = scaledHeightPx / cellDimensions.heightPx;
	let rows = Math.max(1, Math.ceil(heightRows));
	if (maxHeight !== undefined) {
		rows = Math.min(maxHeight, rows);
	}

	if (!optimizeAspectRatio) {
		return { columns, rows };
	}

	if (widthScale <= heightScale) {
		const idealRows = (columns * cellDimensions.widthPx * imageHeight) / (imageWidth * cellDimensions.heightPx);
		rows = chooseLessDistortedCellCount(rows, idealRows);
	} else {
		const idealColumns = (rows * cellDimensions.heightPx * imageWidth) / (imageHeight * cellDimensions.widthPx);
		columns = chooseLessDistortedCellCount(columns, idealColumns);
	}

	return { columns, rows };
}

export function calculateImageRows(
	imageDimensions: ImageDimensions,
	targetWidthCells: number,
	cellDimensions: CellDimensions = { widthPx: 9, heightPx: 18 },
): number {
	return calculateImageCellSize(imageDimensions, targetWidthCells, undefined, cellDimensions).rows;
}

export function getPngDimensions(base64Data: string): ImageDimensions | null {
	try {
		const buffer = Buffer.from(base64Data, "base64");

		if (buffer.length < 24) {
			return null;
		}

		if (buffer[0] !== 0x89 || buffer[1] !== 0x50 || buffer[2] !== 0x4e || buffer[3] !== 0x47) {
			return null;
		}

		const width = buffer.readUInt32BE(16);
		const height = buffer.readUInt32BE(20);

		return { widthPx: width, heightPx: height };
	} catch {
		return null;
	}
}

export function getJpegDimensions(base64Data: string): ImageDimensions | null {
	try {
		const buffer = Buffer.from(base64Data, "base64");

		if (buffer.length < 2) {
			return null;
		}

		if (buffer[0] !== 0xff || buffer[1] !== 0xd8) {
			return null;
		}

		let offset = 2;
		while (offset < buffer.length - 9) {
			if (buffer[offset] !== 0xff) {
				offset++;
				continue;
			}

			const marker = buffer[offset + 1];

			if (marker >= 0xc0 && marker <= 0xc2) {
				const height = buffer.readUInt16BE(offset + 5);
				const width = buffer.readUInt16BE(offset + 7);
				return { widthPx: width, heightPx: height };
			}

			if (offset + 3 >= buffer.length) {
				return null;
			}
			const length = buffer.readUInt16BE(offset + 2);
			if (length < 2) {
				return null;
			}
			offset += 2 + length;
		}

		return null;
	} catch {
		return null;
	}
}

export function getGifDimensions(base64Data: string): ImageDimensions | null {
	try {
		const buffer = Buffer.from(base64Data, "base64");

		if (buffer.length < 10) {
			return null;
		}

		const sig = buffer.slice(0, 6).toString("ascii");
		if (sig !== "GIF87a" && sig !== "GIF89a") {
			return null;
		}

		const width = buffer.readUInt16LE(6);
		const height = buffer.readUInt16LE(8);

		return { widthPx: width, heightPx: height };
	} catch {
		return null;
	}
}

export function getWebpDimensions(base64Data: string): ImageDimensions | null {
	try {
		const buffer = Buffer.from(base64Data, "base64");

		if (buffer.length < 30) {
			return null;
		}

		const riff = buffer.slice(0, 4).toString("ascii");
		const webp = buffer.slice(8, 12).toString("ascii");
		if (riff !== "RIFF" || webp !== "WEBP") {
			return null;
		}

		const chunk = buffer.slice(12, 16).toString("ascii");
		if (chunk === "VP8 ") {
			if (buffer.length < 30) return null;
			const width = buffer.readUInt16LE(26) & 0x3fff;
			const height = buffer.readUInt16LE(28) & 0x3fff;
			return { widthPx: width, heightPx: height };
		} else if (chunk === "VP8L") {
			if (buffer.length < 25) return null;
			const bits = buffer.readUInt32LE(21);
			const width = (bits & 0x3fff) + 1;
			const height = ((bits >> 14) & 0x3fff) + 1;
			return { widthPx: width, heightPx: height };
		} else if (chunk === "VP8X") {
			if (buffer.length < 30) return null;
			const width = (buffer[24] | (buffer[25] << 8) | (buffer[26] << 16)) + 1;
			const height = (buffer[27] | (buffer[28] << 8) | (buffer[29] << 16)) + 1;
			return { widthPx: width, heightPx: height };
		}

		return null;
	} catch {
		return null;
	}
}

export function getImageDimensions(base64Data: string, mimeType: string): ImageDimensions | null {
	if (mimeType === "image/png") {
		return getPngDimensions(base64Data);
	}
	if (mimeType === "image/jpeg") {
		return getJpegDimensions(base64Data);
	}
	if (mimeType === "image/gif") {
		return getGifDimensions(base64Data);
	}
	if (mimeType === "image/webp") {
		return getWebpDimensions(base64Data);
	}
	return null;
}

export function renderImage(
	base64Data: string,
	imageDimensions: ImageDimensions,
	options: ImageRenderOptions = {},
): { sequence: string; columns: number; rows: number; imageId?: number } | null {
	const caps = getCapabilities();

	if (!caps.images) {
		return null;
	}

	const maxWidth = options.maxWidthCells ?? 80;
	// Reduce Kitty's cell-aligned distortion without shrinking iTerm2 reservations.
	const size = calculateImageCellSize(
		imageDimensions,
		maxWidth,
		options.maxHeightCells,
		getCellDimensions(),
		caps.images === "kitty",
	);

	if (caps.images === "kitty") {
		if (options.imageId !== undefined) {
			registerKittyImageMetadata({
				imageId: options.imageId,
				columns: size.columns,
				rows: size.rows,
				widthPx: imageDimensions.widthPx,
				heightPx: imageDimensions.heightPx,
			});
		}
		const sequence = encodeKitty(base64Data, {
			columns: size.columns,
			rows: size.rows,
			imageId: options.imageId,
			moveCursor: options.moveCursor,
		});
		return { sequence, columns: size.columns, rows: size.rows, imageId: options.imageId };
	}

	if (caps.images === "iterm2") {
		const sequence = encodeITerm2(base64Data, {
			width: size.columns,
			height: "auto",
			preserveAspectRatio: options.preserveAspectRatio ?? true,
		});
		return { sequence, columns: size.columns, rows: size.rows };
	}

	return null;
}

/** Longest URL that {@link hyperlink} wraps in an OSC 8 sequence. Real links are far shorter. */
const MAX_HYPERLINK_URL_LENGTH = 8192;

/**
 * Wrap text in an OSC 8 hyperlink sequence.
 * The text is rendered as a clickable hyperlink in terminals that support OSC 8
 * (Ghostty, Kitty, WezTerm, iTerm2, VSCode, and others).
 * In terminals that do not support OSC 8, the escape sequences are ignored
 * and only the plain text is displayed.
 *
 * URLs longer than {@link MAX_HYPERLINK_URL_LENGTH} are not linked: wrapping re-opens the link on
 * every line with the full URL, so a multi-megabyte URL would grow memory quadratically.
 *
 * @param text - The visible text to display
 * @param url - The URL to link to
 */
export function hyperlink(text: string, url: string): string {
	if (url.length > MAX_HYPERLINK_URL_LENGTH) {
		return text;
	}
	return `\x1b]8;;${url}\x1b\\${text}\x1b]8;;\x1b\\`;
}

/** Shorten home-prefixed absolute paths to ~/... for compact display. */
function shortenImagePath(filename: string): string {
	const home = homedir();
	if (home && (filename === home || filename.startsWith(`${home}/`) || filename.startsWith(`${home}\\`))) {
		return `~${filename.slice(home.length)}`;
	}
	return filename;
}

/**
 * Text fallback when the terminal cannot render inline images.
 * Absolute paths are shown shortened (~/...) and, when OSC 8 hyperlinks are
 * available, linked to file:// so the full path remains openable.
 */
export function imageFallback(mimeType: string, dimensions?: ImageDimensions, filename?: string): string {
	const parts: string[] = [];
	if (filename) {
		const display = shortenImagePath(filename);
		if (getCapabilities().hyperlinks && isAbsolute(filename)) {
			parts.push(hyperlink(display, pathToFileURL(filename).href));
		} else {
			parts.push(display);
		}
	}
	parts.push(`[${mimeType}]`);
	if (dimensions) parts.push(`${dimensions.widthPx}x${dimensions.heightPx}`);
	return `[Image: ${parts.join(" ")}]`;
}
