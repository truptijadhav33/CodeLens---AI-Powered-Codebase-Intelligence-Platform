const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const mongoose = require("mongoose");
const path = require("node:path");

function stubModule(absPath, exports) {
  require.cache[absPath] = { id: absPath, filename: absPath, loaded: true, exports };
}

function clearServerCache() {
  const serverRoot = path.resolve(__dirname, "..") + path.sep;
  for (const k of Object.keys(require.cache)) {
    if (k.startsWith(serverRoot) && !k.includes(`${path.sep}node_modules${path.sep}`)) delete require.cache[k];
  }
  for (const name of Object.keys(mongoose.models)) delete mongoose.models[name];
  for (const name of Object.keys(mongoose.modelSchemas || {})) delete mongoose.modelSchemas[name];
}

test("S8: retrieval failures return a generic client error and log internal details server-side", async (t) => {
  process.env.JWT_SECRET = "test-secret";
  process.env.ENCRYPTION_KEY = "test-encryption-key";
  process.env.NODE_ENV = "test";
  process.env.GEMINI_API_KEY = "test-gemini-key";
  clearServerCache();

  const repoId = new mongoose.Types.ObjectId();
  stubModule(require.resolve("../middleware/requireAuth"), (req, _res, next) => {
    req.user = { _id: new mongoose.Types.ObjectId(), username: "tester" };
    next();
  });
  stubModule(require.resolve("../models/Repository"), {
    findOne: async () => ({ _id: repoId, ownerUserId: new mongoose.Types.ObjectId(), activeIngestionVersion: 0 }),
  });
  stubModule(require.resolve("../models/Chunk"), { countDocuments: async () => 4 });
  stubModule(require.resolve("../services/retrieval"), {
    retrieveRelevantChunks: async () => {
      throw new Error("Atlas query failed: secret-cluster-password and provider stack details");
    },
  });

    const repoRoutes = require("../routes/repos");
  const { errorHandler } = require("../middleware/errorHandler");
  const app = express();
  app.use(express.json());
  app.use("/api/repos", repoRoutes);
  app.use(errorHandler);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  t.after(() => new Promise((resolve) => server.close(resolve)));

  const logs = [];
  const originalError = console.error;
  const originalWarn = console.warn;
  console.error = (...args) => logs.push(args.map(String).join(" "));
  console.warn = (...args) => logs.push(args.map(String).join(" "));
  t.after(() => {
    console.error = originalError;
    console.warn = originalWarn;
  });

  const response = await fetch(`http://127.0.0.1:${server.address().port}/api/repos/${repoId}/ask`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ question: "What is in this code?" }),
  });
  const body = await response.json();

  assert.equal(response.status, 500);
  assert.deepEqual(body, { error: "Unable to retrieve code context right now. Please try again later." });
  assert.ok(!JSON.stringify(body).includes("secret-cluster-password"));
  assert.ok(logs.some((line) => line.includes("secret-cluster-password")), "internal detail should be logged server-side");
});
