import assert from "node:assert/strict";
import { test } from "node:test";
import { assistPassage, expressiveRate, type BookRecord } from "../src/index.js";

test("reading assistance bounds passage size and preserves original source", () => {
  const book = {id: "book", sentences: Array.from({length: 15}, (_, i) => String(i) + "x".repeat(800))} as BookRecord;
  assert.equal(assistPassage(book, 0).key, assistPassage(book, 5).key);
  assert.notEqual(assistPassage(book, 0).key, assistPassage(book, 6).key);
  assert.equal(assistPassage(book, 0).text.length, 3200);
  assert.ok(book.sentences[0]?.startsWith("0"));
});

test("expressive pacing is bounded and respects selected baseline", () => {
  assert.equal(expressiveRate("Neutral.", 1), 1);
  assert.ok(expressiveRate("Complex.", 1, "gentle") < 1);
  assert.ok(expressiveRate("Dialogue!", 1, "lively") > 1);
  assert.equal(expressiveRate("Dialogue!", 1.35, "lively"), 1.35);
});
