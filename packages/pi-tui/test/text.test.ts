import assert from "node:assert";
import { describe, it } from "node:test";
import { Text } from "../src/components/text.ts";

describe("Text", () => {
	it("keeps its wrapped lines when the same text is set again", () => {
		const text = new Text("hello world", 0, 0);
		const lines = text.render(5);
		text.setText("hello world");
		assert.strictEqual(text.render(5), lines);
	});

	it("preserves the independent ANSI state of host rendered records", () => {
		const records = ["\x1b[4mfirst", "second\x1b[24m"];
		const grouped = new Text("", 0, 0, undefined, undefined, records).render(20);
		const independentlyRendered = records.flatMap(record => new Text(record, 0, 0).render(20));
		assert.deepStrictEqual(grouped, independentlyRendered);
	});
});
