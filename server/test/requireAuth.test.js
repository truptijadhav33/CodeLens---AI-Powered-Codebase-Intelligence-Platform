const test = require("node:test");
const assert = require("node:assert/strict");
const jwt = require("jsonwebtoken");

async function loadRequireAuth({ secret, user = { _id: "u1" } } = {}) {
  if (secret === undefined) delete process.env.JWT_SECRET;
  else process.env.JWT_SECRET = secret;

  const jwtPath = require.resolve("../lib/jwt");
  const mwPath = require.resolve("../middleware/requireAuth");
  const userPath = require.resolve("../models/User");
  delete require.cache[jwtPath];
  delete require.cache[mwPath];
  delete require.cache[userPath];

  const calls = { findById: null };
  require.cache[userPath] = {
    id: userPath,
    filename: userPath,
    loaded: true,
    exports: {
      findById: async (id) => {
        calls.findById = id;
        return typeof user === "function" ? user(id) : user;
      },
    },
  };

  const requireAuth = require("../middleware/requireAuth");
  return { requireAuth, calls };
}

function makeRes() {
  return {
    statusCode: 200,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
  };
}

test("requireAuth module fails fast when JWT_SECRET is missing", async () => {
  delete process.env.JWT_SECRET;
  const jwtPath = require.resolve("../lib/jwt");
  const mwPath = require.resolve("../middleware/requireAuth");
  delete require.cache[jwtPath];
  delete require.cache[mwPath];
  assert.throws(() => require("../middleware/requireAuth"), /JWT_SECRET/);
});

test("requireAuth rejects missing token", async () => {
  const { requireAuth } = await loadRequireAuth({ secret: "test-secret" });
  const req = { cookies: {} };
  const res = makeRes();
  let nextCalled = false;
  await requireAuth(req, res, () => {
    nextCalled = true;
  });
  assert.equal(nextCalled, false);
  assert.equal(res.statusCode, 401);
  assert.deepEqual(res.body, { error: "Not authenticated" });
});

test("requireAuth rejects invalid token", async () => {
  const { requireAuth } = await loadRequireAuth({ secret: "test-secret" });
  const req = { cookies: { token: "bad.token.value" } };
  const res = makeRes();
  let nextCalled = false;
  await requireAuth(req, res, () => {
    nextCalled = true;
  });
  assert.equal(nextCalled, false);
  assert.equal(res.statusCode, 401);
  assert.deepEqual(res.body, { error: "Invalid or expired token" });
});

test("requireAuth accepts valid token and attaches user", async () => {
  const secret = "test-secret";
  const { requireAuth, calls } = await loadRequireAuth({
    secret,
    user: { _id: "user-123", username: "alice" },
  });
  const token = jwt.sign({ sub: "user-123" }, secret, { expiresIn: "1h" });
  const req = { cookies: { token } };
  const res = makeRes();
  let nextCalled = false;
  await requireAuth(req, res, () => {
    nextCalled = true;
  });
  assert.equal(nextCalled, true);
  assert.equal(calls.findById, "user-123");
  assert.equal(req.user.username, "alice");
});
