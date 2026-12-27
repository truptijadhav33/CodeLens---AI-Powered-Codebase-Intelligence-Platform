const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const mongoose = require("mongoose");
const { MongoMemoryServer } = require("mongodb-memory-server");
const path = require("node:path");

function stubModule(absPath, exports) {
  require.cache[absPath] = { id: absPath, filename: absPath, loaded: true, exports };
}

function clearServerCache() {
  const serverRoot = path.resolve(__dirname, "..") + path.sep;
  for (const k of Object.keys(require.cache)) {
    if (k.startsWith(serverRoot) && !k.includes(`${path.sep}node_modules${path.sep}`)) {
      delete require.cache[k];
    }
  }
  for (const name of Object.keys(mongoose.models)) delete mongoose.models[name];
  for (const name of Object.keys(mongoose.modelSchemas || {})) delete mongoose.modelSchemas[name];
}

async function setup({ embedChunks }) {
  process.env.JWT_SECRET = "test-secret";
  process.env.ENCRYPTION_KEY = "test-encryption-key";
  process.env.GEMINI_API_KEY = "test-gemini-key";
  process.env.NODE_ENV = "test";

  clearServerCache();
  stubModule(require.resolve("../middleware/requireAuth"), (req, _res, next) => next());
  stubModule(require.resolve("../services/github"), {
    GitHubError: class GitHubError extends Error { constructor(status, message) { super(message); this.status = status; } },
  });
  stubModule(require.resolve("../services/chunker"), {
    isEligibleFile: (p) => /\.(js|md)$/.test(p),
    chunkFile: (content) => [content],
    estimateTokens: (s) => Math.ceil(s.length / 4),
  });
  stubModule(require.resolve("../services/embeddings"), {
    embedChunks,
    hashContent: (s) => s,
    GEMINI_EMBED_MODEL: "test-embed-model",
    EMBEDDING_DIMENSION: 2,
    DailyQuotaError: class DailyQuotaError extends Error {},
  });

  const User = require("../models/User");
  const Repository = require("../models/Repository");
  const RepositoryFile = require("../models/RepositoryFile");
  const Chunk = require("../models/Chunk");
  const repoRoutes = require("../routes/repos");

  const app = express();
  app.use(express.json());
  app.use(async (req, _res, next) => {
    req.user = await User.findOne({ username: "tester" });
    next();
  });
  app.use("/api/repos", repoRoutes);
  app.use((err, _req, res, _next) => res.status(500).json({ error: err.message }));

  const server = await new Promise((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  return { server, baseUrl, User, Repository, RepositoryFile, Chunk };
}

async function pollStatus(baseUrl, repoId, target, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  let status;
  while (Date.now() < deadline) {
    const res = await fetch(`${baseUrl}/api/repos/${repoId}/embed-status`);
    status = await res.json();
    if (status.embeddingStatus === target) return status;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`expected status "${target}", last saw "${status?.embeddingStatus}"`);
}

async function seedRepo(User, Repository, RepositoryFile, overrides = {}) {
  const user = await new User({ githubId: "1", username: "tester", avatarUrl: "x", accessToken: "tok" }).save();
  const repo = await new Repository({
    ownerUserId: user._id,
    githubRepoId: "123",
    owner: "octo",
    name: "demo",
    fullName: "octo/demo",
    status: "complete",
    activeIngestionVersion: 1,
    ...overrides,
  }).save();
  await RepositoryFile.insertMany([
    { repositoryId: repo._id, ingestionVersion: 1, path: "index.js", type: "file", size: 12, content: "const a = 1;\n" },
    { repositoryId: repo._id, ingestionVersion: 1, path: "README.md", type: "file", size: 10, content: "# Demo\n" },
    { repositoryId: repo._id, ingestionVersion: 1, path: "config.json", type: "file", size: 10, content: "{}\n" },
  ]);
  return { user, repo };
}

test("embed: returns 202, prevents duplicate runs, polls to completion", async (t) => {
  const mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  t.after(async () => {
    await mongoose.disconnect();
    await mongo.stop();
  });

  let releaseGate;
  const gate = new Promise((resolve) => { releaseGate = resolve; });
  let embedCalls = 0;
  const { server, baseUrl, User, Repository, RepositoryFile, Chunk } = await setup({
    embedChunks: async (chunks) => {
      embedCalls++;
      await gate;
      return { chunks: chunks.map((c) => ({ ...c, embedding: [0.1, 0.2] })), skipped: 0, embedded: chunks.length };
    },
  });
  t.after(() => new Promise((r) => server.close(r)));
  const { repo } = await seedRepo(User, Repository, RepositoryFile);

  const first = await fetch(`${baseUrl}/api/repos/${repo._id}/embed`, { method: "POST" });
  const firstData = await first.json();
  assert.equal(first.status, 202, JSON.stringify(firstData));
  assert.equal(firstData.status, "embedding");
  assert.equal(firstData.repository.embeddingStatus, "embedding");

  const duplicate = await fetch(`${baseUrl}/api/repos/${repo._id}/embed`, { method: "POST" });
  const dupData = await duplicate.json();
  assert.equal(duplicate.status, 409, JSON.stringify(dupData));
  assert.match(dupData.error, /already in progress/i);
  assert.equal(embedCalls, 1, "duplicate request must not start a second embedding job");

  const inProgress = await fetch(`${baseUrl}/api/repos/${repo._id}/embed-status`).then((r) => r.json());
  assert.equal(inProgress.embeddingStatus, "embedding");

  releaseGate();
  const done = await pollStatus(baseUrl, repo._id, "complete");
  assert.equal(done.embeddingCount, 2);
  assert.equal(done.embeddingError, null);
  assert.equal(done.embeddingResult.chunksCreated, 2);
  assert.equal(done.embeddingResult.filesPurged, 2);
  assert.equal(await Chunk.countDocuments({ repositoryId: repo._id }), 2);

  // Chunked paths purged, non-chunked config retained.
  const remaining = await RepositoryFile.find({ repositoryId: repo._id }).lean();
  assert.deepEqual(remaining.map((f) => f.path), ["config.json"]);
});

test("embed: background failure surfaces in status and can be retried", async (t) => {
  const mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  t.after(async () => {
    await mongoose.disconnect();
    await mongo.stop();
  });

  let fail = true;
  const { server, baseUrl, User, Repository, RepositoryFile } = await setup({
    embedChunks: async (chunks) => {
      if (fail) throw new Error("GEMINI daily quota exceeded");
      return { chunks: chunks.map((c) => ({ ...c, embedding: [0.1, 0.2] })), skipped: 0, embedded: chunks.length };
    },
  });
  t.after(() => new Promise((r) => server.close(r)));
  const { repo } = await seedRepo(User, Repository, RepositoryFile);

  const first = await fetch(`${baseUrl}/api/repos/${repo._id}/embed`, { method: "POST" });
  assert.equal(first.status, 202);
  const failed = await pollStatus(baseUrl, repo._id, "failed");
  assert.equal(failed.embeddingError, "Embedding failed. Please retry.");
  const failedDoc = await Repository.findById(repo._id).lean();
  assert.match(failedDoc.embeddingError, /daily quota exceeded/, "internal failure detail remains available server-side");

  fail = false;
  const retry = await fetch(`${baseUrl}/api/repos/${repo._id}/embed`, { method: "POST" });
  assert.equal(retry.status, 202, "failed job must be retryable");
  const done = await pollStatus(baseUrl, repo._id, "complete");
  assert.equal(done.embeddingCount, 2);
  assert.equal(done.embeddingError, null);
});

test("embed: re-run after raw chunked files were purged reuses existing chunks", async (t) => {
  const mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  t.after(async () => {
    await mongoose.disconnect();
    await mongo.stop();
  });

  let embedCalls = 0;
  const { server, baseUrl, User, Repository, RepositoryFile, Chunk } = await setup({
    embedChunks: async (chunks) => {
      embedCalls++;
      return { chunks: chunks.map((c) => ({ ...c, embedding: [0.1, 0.2] })), skipped: 0, embedded: chunks.length };
    },
  });
  t.after(() => new Promise((r) => server.close(r)));
  const { repo } = await seedRepo(User, Repository, RepositoryFile, {
    embeddingStatus: "complete",
    embeddingCompletedAt: new Date(),
    embeddingCount: 1,
  });

  // Completed embeddings purge raw chunked source, leaving only non-chunked config.
  await RepositoryFile.deleteMany({ repositoryId: repo._id, path: { $in: ["index.js", "README.md"] } });
  await Chunk.create({
    repositoryId: repo._id,
    path: "index.js",
    chunkIndex: 0,
    content: "const a = 1;",
    tokenCount: 3,
    contentHash: "hash-1",
    embedding: [0.1, 0.2],
  });

  const res = await fetch(`${baseUrl}/api/repos/${repo._id}/embed`, { method: "POST" });
  const body = await res.json();
  assert.equal(res.status, 200, JSON.stringify(body));
  assert.equal(body.status, "complete");
  assert.equal(embedCalls, 0, "existing chunks must be reused instead of re-embedding");

  const status = await fetch(`${baseUrl}/api/repos/${repo._id}/embed-status`).then((r) => r.json());
  assert.equal(status.embeddingStatus, "complete");
  assert.equal(status.embeddingCount, 1);
  assert.equal(await Chunk.countDocuments({ repositoryId: repo._id }), 1);
});

test("recovery: startup resets interrupted jobs so they can be re-run", async (t) => {
  const mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  t.after(async () => {
    await mongoose.disconnect();
    await mongo.stop();
  });

  const { server, baseUrl, User, Repository, RepositoryFile } = await setup({
    embedChunks: async (chunks) => ({
      chunks: chunks.map((c) => ({ ...c, embedding: [0.1, 0.2] })),
      skipped: 0,
      embedded: chunks.length,
    }),
  });
  t.after(() => new Promise((r) => server.close(r)));

  const { repo } = await seedRepo(User, Repository, RepositoryFile, {
    embeddingStatus: "embedding",
    embeddingStartedAt: new Date(Date.now() - 60_000),
    embeddingRunId: "orphaned-run",
    analysisStatus: "analyzing",
  });

  const { recoverInterruptedJobs } = require("../services/jobRecovery");
  const counts = await recoverInterruptedJobs();
  assert.equal(counts.embedding, 1);
  assert.equal(counts.analysis, 1);

  const recovered = await Repository.findById(repo._id).lean();
  assert.equal(recovered.embeddingStatus, "failed");
  assert.match(recovered.embeddingError, /interrupted by a server restart/i);
  assert.equal(recovered.embeddingRunId, null);
  assert.equal(recovered.analysisStatus, "failed");

  const restart = await fetch(`${baseUrl}/api/repos/${repo._id}/embed`, { method: "POST" });
  assert.equal(restart.status, 202);
  const done = await pollStatus(baseUrl, repo._id, "complete");
  assert.equal(done.embeddingCount, 2);
});

test("embed: stale claim expires and can be reclaimed without startup recovery", async (t) => {
  const mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  t.after(async () => {
    await mongoose.disconnect();
    await mongo.stop();
  });

  process.env.EMBED_STALE_MS = "1000";
  t.after(() => { delete process.env.EMBED_STALE_MS; });

  const { server, baseUrl, User, Repository, RepositoryFile } = await setup({
    embedChunks: async (chunks) => ({
      chunks: chunks.map((c) => ({ ...c, embedding: [0.1, 0.2] })),
      skipped: 0,
      embedded: chunks.length,
    }),
  });
  t.after(() => new Promise((r) => server.close(r)));
  const { repo } = await seedRepo(User, Repository, RepositoryFile, {
    embeddingStatus: "embedding",
    embeddingStartedAt: new Date(Date.now() - 120_000),
    embeddingRunId: "stale-run",
  });

  const res = await fetch(`${baseUrl}/api/repos/${repo._id}/embed`, { method: "POST" });
  assert.equal(res.status, 202, "stale claim should be reclaimed");
  const done = await pollStatus(baseUrl, repo._id, "complete");
  assert.equal(done.embeddingCount, 2);
});
