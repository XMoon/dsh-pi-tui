import assert from "node:assert";
import { describe, it } from "node:test";
import { UNDO_STACK_LIMIT, UndoStack } from "../src/undo-stack.ts";

describe("UndoStack", () => {
	it("stores caller-detached snapshots as-is, most recent first (X004B)", () => {
		const stack = new UndoStack<{ lines: string[] }>();
		const first = { lines: ["a"] };
		const second = { lines: ["b"] };
		assert.strictEqual(stack.push(first), undefined);
		assert.strictEqual(stack.push(second), undefined);

		assert.strictEqual(stack.pop(), second);
		assert.strictEqual(stack.pop(), first);
		assert.strictEqual(stack.pop(), undefined);
	});

	it("returns the oldest evicted snapshot when the stack is full", () => {
		const stack = new UndoStack<number>();
		for (let step = 0; step < UNDO_STACK_LIMIT; step++) {
			assert.strictEqual(stack.push(step), undefined);
		}
		assert.strictEqual(stack.push(UNDO_STACK_LIMIT), 0);
		assert.strictEqual(stack.push(UNDO_STACK_LIMIT + 1), 1);
		assert.strictEqual(stack.length, UNDO_STACK_LIMIT);
	});

	it("keeps at most the limit, dropping the oldest snapshots", () => {
		const stack = new UndoStack<number>();
		for (let step = 0; step < UNDO_STACK_LIMIT + 5; step++) stack.push(step);

		assert.strictEqual(stack.length, UNDO_STACK_LIMIT);
		assert.strictEqual(stack.pop(), UNDO_STACK_LIMIT + 4);
		let oldest: number | undefined;
		for (let snapshot = stack.pop(); snapshot !== undefined; snapshot = stack.pop()) oldest = snapshot;
		assert.strictEqual(oldest, 5);
	});
});
