const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const { createOriginGuard } = require("../middleware/originGuard");

async function startApp() {
  const app = express();
  app.use(createOriginGuard("https://app.example.com"));
  app.all("/mutate", (_req, res) => res.status(204).end());
  app.get("/read", (_req, res) => res.status(204).end());
  const server = await new Promise((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  return { server, baseUrl: `http://127.0.0.1:${server.address().port}` };
}

test("S3: state-changing requests require an exact configured Origin", async (t) => {
  const { server, baseUrl } = await startApp();
  t.after(() => new Promise((resolve) => server.close(resolve)));

  for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
    const allowed = await fetch(`${baseUrl}/mutate`, { method, headers: { Origin: "https://app.example.com" } });
    assert.equal(allowed.status, 204, `${method} with matching origin should pass`);

    const wrongOrigin = await fetch(`${baseUrl}/mutate`, { method, headers: { Origin: "https://attacker.example" } });
    assert.equal(wrongOrigin.status, 403, `${method} with foreign origin should fail`);
    assert.deepEqual(await wrongOrigin.json(), { error: "Request origin is not allowed." });

    const missingOrigin = await fetch(`${baseUrl}/mutate`, { method });
    assert.equal(missingOrigin.status, 403, `${method} without Origin should fail`);
  }
});

test("S3: safe methods do not require Origin", async (t) => {
  const { server, baseUrl } = await startApp();
  t.after(() => new Promise((resolve) => server.close(resolve)));

  assert.equal((await fetch(`${baseUrl}/read`)).status, 204);
  assert.equal((await fetch(`${baseUrl}/read`, { headers: { Origin: "https://attacker.example" } })).status, 204);
});

test("S3: Origin comparison normalizes configured URL paths and rejects malformed values", async (t) => {
  const app = express();
  app.use(createOriginGuard("https://app.example.com/base/path/"));
  app.post("/mutate", (_req, res) => res.status(204).end());
  const server = await new Promise((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}/mutate`;

  assert.equal((await fetch(url, { method: "POST", headers: { Origin: "https://app.example.com" } })).status, 204);
  assert.equal((await fetch(url, { method: "POST", headers: { Origin: "null" } })).status, 403);
});
