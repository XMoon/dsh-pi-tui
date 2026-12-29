/** Most undo steps kept: far more than an editing session reaches, but a bound on memory. */
export const UNDO_STACK_LIMIT = 1000;

/**
 * Generic undo stack with caller-detached snapshot semantics.
 *
 * Stores snapshots as-is: callers must push already-detached state (the
 * editor shallow-clones its mutable containers; the input pushes immutable
 * primitives). Popped snapshots are returned directly (no re-cloning) since
 * they are already detached. (dsh-pi-tui divergence X004B: the previous
 * clone-on-push semantics re-deep-cloned every snapshot, so the editor's
 * shallow snapshot was pointless — O(document) memory churn per edit.)
 *
 * Holds at most `UNDO_STACK_LIMIT` snapshots; pushing more drops the oldest. Each snapshot is a
 * full copy of the editor text, so an unbounded stack grew with every word typed into a large prompt.
 */
export class UndoStack<S> {
	private stack: S[] = [];

	/** Store the given (caller-detached) snapshot, returning the oldest snapshot dropped when full. */
	push(state: S): S | undefined {
		let evicted: S | undefined;
		if (this.stack.length >= UNDO_STACK_LIMIT) evicted = this.stack.shift();
		this.stack.push(state);
		return evicted;
	}

	/** Pop and return the most recent snapshot, or undefined if empty. */
	pop(): S | undefined {
		return this.stack.pop();
	}

	/** Remove all snapshots. */
	clear(): void {
		this.stack.length = 0;
	}

	/**
	 * Transform every snapshot in place while preserving the stack order.
	 * Narrow internal primitive used by Editor.retireDraftImageFromUndo() to
	 * trim a retired image occurrence from older snapshots; this is not a
	 * generic public UndoStack API.
	 */
	transformSnapshots(transform: (state: S) => S): void {
		this.stack = this.stack.map(transform);
	}

	get length(): number {
		return this.stack.length;
	}
}
