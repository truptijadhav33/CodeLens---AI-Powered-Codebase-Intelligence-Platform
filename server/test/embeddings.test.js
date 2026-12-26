const test = require("node:test");
const assert = require("node:assert/strict");

test("embedTexts preserves order when batches run concurrently", async () => {
  process.env.GEMINI_API_KEY = "test-key";
  const { embedTexts } = require("../services/embeddings");

  const originalFetch = global.fetch;
  let call = 0;
  global.fetch = async (_url, options) => {
    const body = JSON.parse(options.body);
    const idx = call++;
    // First batch finishes last on purpose: results must still be ordered.
    await new Promise((r) => setTimeout(r, idx === 0 ? 60 : 5));
    return {
      ok: true,
      json: async () => ({
        embeddings: body.requests.map((req) => {
          const text = req.content.parts[0].text;
          return { values: [Number(text.slice(1))] };
        }),
      }),
    };
  };

  try {
    const texts = Array.from({ length: 120 }, (_, i) => `t${i}`);
    const out = await embedTexts(texts);
    assert.equal(out.length, 120);
    assert.deepEqual(out.map((v) => v[0]), Array.from({ length: 120 }, (_, i) => i));
  } finally {
    global.fetch = originalFetch;
  }
});
