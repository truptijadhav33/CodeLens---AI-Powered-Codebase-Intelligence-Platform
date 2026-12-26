// Local, reproducible before/after timing for the same repository fixture.
// Uses an in-memory MongoDB and a deterministic GitHub stub with realistic
// per-blob latency (no live DB writes, no GitHub quota consumption).
//
//   node server/scripts/benchmarkIngest.cjs
//   BENCH_BLOBS=120 BENCH_BLOB_DELAY_MS=60 node server/scripts/benchmarkIngest.cjs
//
// "before" = INGEST_BLOB_CONCURRENCY=1 (old sequential blob fetching)
// "after"  = INGEST_BLOB_CONCURRENCY=5 (new bounded worker pool)

const express = require("express");
const mongoose = require("mongoose");
const { MongoMemoryServer } = require("mongodb-memory-server");
const path = require("node:path");

const BLOB_COUNT = Math.max(1, Number(process.env.BENCH_BLOBS || 120));
const BLOB_DELAY_MS = Math.max(1, Number(process.env.BENCH_BLOB_DELAY_MS || 60));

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

async function main() {
  const mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());

  process.env.JWT_SECRET = "bench-secret";
  process.env.ENCRYPTION_KEY = "bench-encryption-key";
  process.env.NODE_ENV = "test";

  const tree = Array.from({ length: BLOB_COUNT }, (_, i) => ({
    path: `src/file-${String(i).padStart(3, "0")}.js`,
    type: "blob",
    size: 240,
    sha: `sha-${i}`,
  }));

  let blobStart = 0;
  let blobEnd = 0;
  const github = {
    getRepo: async () => ({
      id: "bench-repo",
      owner: "octo",
      name: "demo",
      fullName: "octo/demo",
      description: "ingest benchmark fixture",
      language: "JavaScript",
      defaultBranch: "main",
      isPrivate: false,
      topics: [],
      starCount: 0,
      avatarUrl: null,
    }),
    getFileTree: async () => tree,
    getBlobContent: async (_token, _owner, _repo, sha) => {
      const now = Date.now();
      if (!blobStart) blobStart = now;
      await new Promise((r) => setTimeout(r, BLOB_DELAY_MS));
      blobEnd = Date.now();
      return `// ${sha}\n${"const x = 1;\n".repeat(14)}`;
    },
    GitHubError: class GitHubError extends Error {
      constructor(status, message) {
        super(message);
        this.status = status;
      }
    },
  };

  clearServerCache();
  stubModule(require.resolve("../middleware/requireAuth"), (req, _res, next) => next());
  stubModule(require.resolve("../services/github"), github);

  const User = require("../models/User");
  const repoRoutes = require("../routes/repos");
  const app = express();
  app.use(express.json());
  app.use(async (req, _res, next) => {
    req.user = await User.findOne({ username: "bench" });
    next();
  });
  app.use("/api/repos", repoRoutes);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  await new User({ githubId: "bench", username: "bench", avatarUrl: "x", accessToken: "tok" }).save();

  const originalLog = console.log;
  let lastServerLog = null;
  console.log = (...args) => {
    if (typeof args[0] === "string" && args[0].startsWith("[ingest]")) lastServerLog = args[0];
    else originalLog(...args);
  };

  async function run(concurrency) {
    process.env.INGEST_BLOB_CONCURRENCY = String(concurrency);
    blobStart = 0;
    blobEnd = 0;
    lastServerLog = null;
    const t0 = Date.now();
    const res = await fetch(`${baseUrl}/api/repos/ingest`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ owner: "octo", repo: "demo" }),
    });
    const data = await res.json();
    const totalMs = Date.now() - t0;
    if (res.status !== 201) throw new Error(`ingest failed: ${res.status} ${JSON.stringify(data)}`);
    return {
      concurrency,
      totalMs,
      blobMs: blobEnd - blobStart,
      files: data.repository.fileCount,
      version: data.repository.activeIngestionVersion,
      serverLog: lastServerLog,
    };
  }

  try {
    // Same repository (octo/demo) and same 120-blob fixture, re-ingested twice.
    const before = await run(1);
    const after = await run(5);
    const speedup = (before.totalMs / after.totalMs).toFixed(2);
    console.log = originalLog;
    console.log(`\nIngest benchmark — same repo octo/demo (${BLOB_COUNT} blobs, ${BLOB_DELAY_MS}ms/blob simulated GitHub latency)`);
    console.log("phase        concurrency   blobs   blob-phase   HTTP total   version");
    for (const [label, r] of [["before", before], ["after", after]]) {
      console.log(
        `${label.padEnd(12)} ${String(r.concurrency).padStart(11)}   ${String(r.files).padStart(5)}   ${(r.blobMs + "ms").padStart(10)}   ${(r.totalMs + "ms").padStart(10)}   v${r.version}`
      );
      console.log(`  server: ${r.serverLog}`);
    }
    console.log(`speedup: ${speedup}x faster (HTTP round-trip)\n`);
  } finally {
    console.log = originalLog;
    server.close();
    await mongoose.disconnect();
    await mongo.stop();
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
