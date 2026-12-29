import { LAYOUT_NODE, type ScrollLayoutNode } from "../layout-node.ts";
import { type ChildLines, type ChildLinesAnchor, type Component, Container, getRenderedChildLines } from "../tui.ts";
import { copySelectionRowMetadata } from "../selection-row-metadata.ts";

export type ScrollViewScrollbar = "hidden" | "auto" | "always";

export interface ScrollViewOptions {
	axis?: "vertical";
	follow?: "none" | "end";
	primary?: boolean;
	overscroll?: "chain" | "contain";
	scrollbar?: ScrollViewScrollbar;
	scrollbarTrackStyle?: (text: string) => string;
	scrollbarThumbStyle?: (text: string) => string;
	scrollbarHideDelayMs?: number;
	/**
	 * Internal opt-in: this view's selection copies the logical displayed text
	 * (row provenance sidecar) instead of the historical physical-row heuristic.
	 * Only the host transcript fullscreen view sets it; this is not a setting.
	 * (dsh-pi-tui divergence X081.)
	 */
	selectionCopy?: "logical";
}

export interface ScrollViewScrollToOptions {
	/** Keep follow-end disabled even when the target is the current content end. */
	disableFollow?: boolean;
}

export class ScrollView extends Container {
	private readonly child: Component;
	readonly followEnd: boolean;
	readonly primary: boolean;
	readonly overscroll: "chain" | "contain";
	readonly selectionCopy: "logical" | undefined;
	readonly scrollbarTrackStyle: (text: string) => string;
	readonly scrollbarThumbStyle: (text: string) => string;
	private currentScrollbar: ScrollViewScrollbar;
	private readonly scrollbarHideDelayMs: number;
	private currentScrollTop = 0;
	private contentHeight = 0;
	private currentViewportHeight = 0;
	/**
	 * The child's lines at the last layout, to map the top row onto rewrapped content: the child replaces its own when
	 * it renders at a new width, before this view's layout. Usually the same object the child holds. Kept only while it
	 * can be used: the child is a container whose lines match the laid-out rows, and the view is not following the end
	 * (which needs no anchor), so a following view holds no reference to old output.
	 */
	private contentLines: ChildLines | undefined;
	/**
	 * The anchor the last width change scrolled to. Used again on the next width change until a scroll or a content
	 * change, so resizing back and forth returns to the same row: anchoring afresh at each width would move to the
	 * start of the row holding the anchor, one row further up each time.
	 */
	private resizeAnchor: ChildLinesAnchor | undefined;
	private followingEnd: boolean;
	private followSuppressedAtEnd = false;
	private requestRenderCallback: (() => void) | undefined;
	private transientScrollbarVisible = false;
	private scrollbarActive = false;
	private scrollbarHideTimer: NodeJS.Timeout | undefined;

	constructor(component: Component, options: ScrollViewOptions = {}) {
		super();
		if (options.axis !== undefined && options.axis !== "vertical") {
			throw new Error(`Unsupported ScrollView axis: ${options.axis}`);
		}
		this.child = component;
		this.children.push(component);
		this.followEnd = (options.follow ?? "none") === "end";
		this.followingEnd = this.followEnd;
		this.primary = options.primary ?? false;
		this.overscroll = options.overscroll ?? "chain";
		this.selectionCopy = options.selectionCopy;
		this.currentScrollbar = options.scrollbar ?? "hidden";
		this.scrollbarTrackStyle = options.scrollbarTrackStyle ?? ((text) => `\x1b[90m${text}\x1b[39m`);
		this.scrollbarThumbStyle = options.scrollbarThumbStyle ?? ((text) => `\x1b[37m${text}\x1b[39m`);
		this.scrollbarHideDelayMs = Math.max(0, Math.floor(options.scrollbarHideDelayMs ?? 1000));
	}

	get scrollTop(): number {
		return this.currentScrollTop;
	}

	get isFollowingEnd(): boolean {
		return this.followingEnd;
	}

	get viewportHeight(): number {
		return this.currentViewportHeight;
	}

	get scrollbar(): ScrollViewScrollbar {
		return this.currentScrollbar;
	}

	get isScrollbarVisible(): boolean {
		if (this.scrollbar === "always") return this.currentViewportHeight > 0;
		return (
			this.scrollbar === "auto" && this.contentHeight > this.currentViewportHeight && this.transientScrollbarVisible
		);
	}

	get isScrollbarActive(): boolean {
		return this.scrollbarActive;
	}

	/** Whether the content currently exceeds the viewport (scrolling is possible). (dsh-pi-tui divergence X028.) */
	get canScroll(): boolean {
		return this.contentHeight > this.currentViewportHeight;
	}

	setScrollbar(scrollbar: ScrollViewScrollbar): void {
		if (scrollbar === this.currentScrollbar) return;
		this.currentScrollbar = scrollbar;
		if (scrollbar !== "auto") this.hideTransientScrollbar();
		else if (this.scrollbarActive) this.markScrollbarActivity();
		this.requestRenderCallback?.();
	}

	getContentWidth(width: number): number {
		return this.scrollbar === "always" && width > 1 ? width - 1 : width;
	}

	private markScrollbarActivity(): void {
		if (this.scrollbar !== "auto" || this.contentHeight <= this.currentViewportHeight) return;
		this.transientScrollbarVisible = true;
		if (this.scrollbarHideTimer) {
			clearTimeout(this.scrollbarHideTimer);
			this.scrollbarHideTimer = undefined;
		}
		if (this.scrollbarActive) return;
		this.scrollbarHideTimer = setTimeout(() => {
			this.scrollbarHideTimer = undefined;
			this.transientScrollbarVisible = false;
			this.requestRenderCallback?.();
		}, this.scrollbarHideDelayMs);
		this.scrollbarHideTimer.unref();
	}

	private hideTransientScrollbar(): void {
		this.transientScrollbarVisible = false;
		if (!this.scrollbarHideTimer) return;
		clearTimeout(this.scrollbarHideTimer);
		this.scrollbarHideTimer = undefined;
	}

	setScrollbarActive(active: boolean): void {
		if (active === this.scrollbarActive) return;
		this.scrollbarActive = active;
		this.markScrollbarActivity();
		this.requestRenderCallback?.();
	}

	scrollTo(scrollTop: number, options: ScrollViewScrollToOptions = {}): void {
		const requested = Number.isFinite(scrollTop) ? Math.trunc(scrollTop) : this.currentScrollTop;
		const maxScrollTop = Math.max(0, this.contentHeight - this.currentViewportHeight);
		const next = Math.max(0, Math.min(maxScrollTop, requested));
		const nextFollowSuppressedAtEnd = options.disableFollow === true && next === maxScrollTop;
		const nextFollowingEnd = !nextFollowSuppressedAtEnd && this.followEnd && next === maxScrollTop;
		if (
			next === this.currentScrollTop &&
			nextFollowingEnd === this.followingEnd &&
			nextFollowSuppressedAtEnd === this.followSuppressedAtEnd
		) {
			return;
		}
		const moved = next !== this.currentScrollTop;
		if (moved) this.resizeAnchor = undefined;
		this.currentScrollTop = next;
		this.followingEnd = nextFollowingEnd;
		this.followSuppressedAtEnd = nextFollowSuppressedAtEnd;
		if (moved) this.markScrollbarActivity();
		this.requestRenderCallback?.();
	}

	scrollBy(lines: number): number {
		const requested = Number.isFinite(lines) ? Math.trunc(lines) : 0;
		if (requested === 0) return 0;
		const maxScrollTop = Math.max(0, this.contentHeight - this.currentViewportHeight);
		const start = this.followingEnd ? maxScrollTop : this.currentScrollTop;
		const next = Math.max(0, Math.min(maxScrollTop, start + requested));
		const moved = next - start;
		const wasFollowingEnd = this.followingEnd;
		if (moved !== 0) this.resizeAnchor = undefined;
		this.currentScrollTop = next;
		this.followingEnd = this.followEnd && next === maxScrollTop;
		this.followSuppressedAtEnd = false;
		if (moved !== 0) this.markScrollbarActivity();
		if (moved !== 0 || this.followingEnd !== wasFollowingEnd) this.requestRenderCallback?.();
		return requested - moved;
	}

	scrollToStart(): void {
		const changed =
			this.currentScrollTop !== 0 ||
			this.followingEnd !== (this.followEnd && this.contentHeight <= this.currentViewportHeight);
		this.currentScrollTop = 0;
		this.followingEnd = this.followEnd && this.contentHeight <= this.currentViewportHeight;
		this.followSuppressedAtEnd = false;
		if (changed) {
			this.resizeAnchor = undefined;
			this.markScrollbarActivity();
			this.requestRenderCallback?.();
		}
	}

	scrollToEnd(): void {
		const next = Math.max(0, this.contentHeight - this.currentViewportHeight);
		const changed = this.currentScrollTop !== next || this.followingEnd !== this.followEnd;
		this.currentScrollTop = next;
		this.followingEnd = this.followEnd;
		this.followSuppressedAtEnd = false;
		if (changed) {
			this.resizeAnchor = undefined;
			this.markScrollbarActivity();
			this.requestRenderCallback?.();
		}
	}

	updateLayout(contentHeight: number, viewportHeight: number, requestRender: () => void): void {
		const previousViewportHeight = this.currentViewportHeight;
		this.contentHeight = Math.max(0, Math.floor(contentHeight));
		this.currentViewportHeight = Math.max(0, Math.floor(viewportHeight));
		this.requestRenderCallback = requestRender;
		const previousContent = this.contentLines;
		// Read from the child rather than passed in, so wrappers of updateLayout() cannot drop it. The child lines describe
		// the rows just laid out only when they have the same height: a wrapper around the child's render() that adds or
		// removes rows makes them unusable, one that only restyles rows keeps them.
		const rendered = getRenderedChildLines(this.child);
		const content = rendered?.height === this.contentHeight ? rendered : undefined;
		const maxScrollTop = Math.max(0, this.contentHeight - this.currentViewportHeight);
		let anchor: ChildLinesAnchor | undefined;
		if (this.followingEnd) {
			this.currentScrollTop = maxScrollTop;
		} else {
			let scrollTop = this.currentScrollTop;
			// A new width rewraps the content, so the old row index points at other content (#13255): keep the text
			// that was at the top in view instead.
			if (content && previousContent && content.width !== previousContent.width) {
				anchor = this.resizeAnchor ?? previousContent.anchorAt(scrollTop);
				const row = anchor && content.rowOf(anchor);
				if (row === undefined) anchor = undefined;
				else scrollTop = row;
			}
			this.currentScrollTop = Math.max(0, Math.min(scrollTop, maxScrollTop));
			// A resize that brings the end into view does not start following it: the reader is still at the anchor,
			// and narrowing back returns there.
			if (anchor && this.currentScrollTop === maxScrollTop) this.followSuppressedAtEnd = true;
		}
		if (this.currentScrollTop < maxScrollTop) this.followSuppressedAtEnd = false;
		// (dsh-pi-tui divergence X055.) Re-arming follow-end when the clamped
		// scroll reaches the maximum means "the user's position caught up to the
		// bottom" — true when the CONTENT shrank (a fold/collapse). A VIEWPORT
		// growth (pinned chrome rows appearing/disappearing, terminal resize)
		// shrinks maxScrollTop without changing the content, so re-arming would
		// steal a historical scroll position the user never left. When BOTH
		// happen in one pass the viewport growth wins: a structural
		// screen-capacity change must never be read as "the user caught up to
		// the tail". The first layout (previousViewportHeight 0) is not a growth.
		const viewportGrew = previousViewportHeight > 0 && this.currentViewportHeight > previousViewportHeight;
		if (this.followEnd && this.currentScrollTop === maxScrollTop && !this.followSuppressedAtEnd) {
			// A viewport growth that clamps a NON-following scroll onto the new
			// maximum must not re-arm follow-end — not even on a later passive
			// repaint at the same geometry. Suppress the re-arm until the user
			// scrolls again (scrollBy/scrollToEnd clear the suppression).
			if (viewportGrew && !this.followingEnd) this.followSuppressedAtEnd = true;
			else this.followingEnd = true;
		}
		// Old output is dropped once it cannot be used: when following the end, and when the content changed without a
		// width change (the kept anchor's place may have moved).
		if (this.followingEnd) {
			this.contentLines = undefined;
			this.resizeAnchor = undefined;
		} else {
			this.contentLines = content;
			if (anchor) this.resizeAnchor = anchor;
			else if (content !== previousContent) this.resizeAnchor = undefined;
		}
		if (this.contentHeight <= this.currentViewportHeight) this.hideTransientScrollbar();
	}

	override addChild(_component: Component): void {
		throw new Error("ScrollView has exactly one child");
	}

	override removeChild(_component: Component): void {
		throw new Error("ScrollView child cannot be removed");
	}

	override clear(): void {
		throw new Error("ScrollView child cannot be cleared");
	}

	/**
	 * Release the component's resources: the scrollbar hide timer and the
	 * layout's render callback. Called by containers on removeChild/clear, so
	 * a discarded ScrollView neither fires stray renders nor keeps the TUI
	 * (and itself) alive through the timer closure. (dsh-pi-tui divergence X007.)
	 */
	override dispose(): void {
		this.hideTransientScrollbar();
		this.requestRenderCallback = undefined;
		super.dispose();
	}

	override render(width: number): readonly string[] {
		const contentWidth = this.getContentWidth(width);
		const lines = this.child.render(contentWidth);
		if (contentWidth === width) return lines;
		const padded = lines.map((line) => `${line} `);
		return copySelectionRowMetadata(padded, lines);
	}

	[LAYOUT_NODE](): ScrollLayoutNode {
		return { type: "scroll", component: this.child, state: this };
	}
}
