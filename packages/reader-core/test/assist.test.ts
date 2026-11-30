import assert from "node:assert/strict";
import { test } from "node:test";
import { assistPassage, expressiveRate, validateAssistUrl, checkReadingService, type BookRecord } from "../src/index.js";

test("reading assistance bounds passage size and preserves original source", () => {
  const book = {id: "book", sentences: Array.from({length: 15}, (_, i) => String(i) + "x".repeat(100))} as BookRecord;
  assert.equal(assistPassage(book, 0).key, assistPassage(book, 5).key);
  assert.notEqual(assistPassage(book, 0).key, assistPassage(book, 6).key);
  assert.ok(assistPassage(book, 0).text.length <= 3200);
  assert.ok(book.sentences[0]?.startsWith("0"));
});

test("expressive pacing is bounded and respects selected baseline", () => {
  assert.equal(expressiveRate("Neutral.", 1), 1);
  assert.ok(expressiveRate("Complex.", 1, "gentle") < 1);
  assert.ok(expressiveRate("Dialogue!", 1, "lively") > 1);
  assert.equal(expressiveRate("Dialogue!", 1.35, "lively"), 1.35);
});

test("oversized groups focus the requested sentence and do not split Unicode pairs", () => {
  const book = {id: "book", sentences: ["x".repeat(5000), "current sentence", "a".repeat(3199) + "😀"]} as BookRecord;
  assert.equal(assistPassage(book, 1).text, "current sentence");
  assert.equal(assistPassage(book, 0).text.length, 3200);
  assert.equal(assistPassage(book, 2).text, "a".repeat(3199));
  assert.notEqual(assistPassage(book, 0).key, assistPassage(book, 1).key);
});

test("service URL validation refuses remote plaintext and embedded credentials", () => {
  assert.equal(validateAssistUrl(" https://service.example/ "), "https://service.example");
  assert.equal(validateAssistUrl("http://127.0.0.1:8787"), "http://127.0.0.1:8787");
  assert.throws(() => validateAssistUrl("http://service.example"));
  assert.throws(() => validateAssistUrl("https://user:pass@service.example"));
  assert.throws(() => validateAssistUrl("https://service.example?token=secret"));
});

test("connection check sends no passage and validates configuration flags", async () => {
  const original = globalThis.fetch;
  const requests: string[] = [];
  try {
    globalThis.fetch = async (input, init) => {
      requests.push(String(input));
      assert.equal(init?.method, "GET");
      assert.equal(init?.body, undefined);
      assert.equal(new Headers(init?.headers).get("X-ReadAloud-Token"), "test-token");
      return new Response(JSON.stringify(String(input).endsWith("/voices") ? { configured: false } : { gemini: true, groq: true }), {status: 200});
    };
    assert.deepEqual(await checkReadingService({baseUrl: "https://service.example", token: "test-token"}, new AbortController().signal), {gemini: true, groq: true, neural: false});
    assert.equal(requests.length, 2);
  } finally { globalThis.fetch = original; }
});
