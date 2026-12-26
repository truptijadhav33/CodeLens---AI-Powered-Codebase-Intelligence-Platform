const test = require("node:test");
const assert = require("node:assert/strict");

function loadGithubWithEnv(env) {
  for (const key of ["GITHUB_BACKOFF_MIN_MS", "GITHUB_RATE_LIMIT_RETRIES"]) {
    if (env[key] == null) delete process.env[key];
    else process.env[key] = String(env[key]);
  }
  const githubPath = require.resolve("../services/github");
  delete require.cache[githubPath];
  return require("../services/github");
}

function fakeResponse(status, body = {}, headers = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name) => headers[name.toLowerCase()] ?? null },
    json: async () => body,
  };
}

test("github: concurrent calls share a rate-limit backoff and retry successfully", async () => {
  const github = loadGithubWithEnv({ GITHUB_BACKOFF_MIN_MS: 20, GITHUB_RATE_LIMIT_RETRIES: 2 });
  const originalFetch = global.fetch;
  const calls = [];
  global.fetch = async () => {
    calls.push(Date.now());
    if (calls.length <= 3) {
      return fakeResponse(429, { message: "API rate limit exceeded" }, { "retry-after": "0" });
    }
    return fakeResponse(200, { content: Buffer.from("ok").toString("base64") });
  };

  try {
    const results = await Promise.all([
      github.getBlobContent("tok", "o", "r", "sha1"),
      github.getBlobContent("tok", "o", "r", "sha2"),
      github.getBlobContent("tok", "o", "r", "sha3"),
    ]);
    assert.deepEqual(results, ["ok", "ok", "ok"]);
    assert.equal(calls.length, 6); // 3 rate-limited, then 3 successful after the shared cooldown
    assert.ok(calls[3] - calls[0] >= 15, `expected shared backoff, got ${calls[3] - calls[0]}ms`);
  } finally {
    global.fetch = originalFetch;
  }
});

test("github: exhausted rate-limit retries throw GitHubError(429)", async () => {
  const github = loadGithubWithEnv({ GITHUB_BACKOFF_MIN_MS: 10, GITHUB_RATE_LIMIT_RETRIES: 1 });
  const originalFetch = global.fetch;
  let calls = 0;
  global.fetch = async () => {
    calls++;
    return fakeResponse(403, { message: "API rate limit exceeded" }, { "x-ratelimit-remaining": "0", "retry-after": "0" });
  };

  try {
    await assert.rejects(
      () => github.getBlobContent("tok", "o", "r", "sha1"),
      (err) => err.status === 403 && /rate limit/i.test(err.message)
    );
    assert.equal(calls, 2); // initial + 1 retry
  } finally {
    global.fetch = originalFetch;
  }
});
