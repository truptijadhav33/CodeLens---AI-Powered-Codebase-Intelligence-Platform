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
  // Also clear compiled mongoose models between runs.
  for (const name of Object.keys(mongoose.models)) {
    delete mongoose.models[name];
  }
  for (const name of Object.keys(mongoose.modelSchemas || {})) {
    delete mongoose.modelSchemas[name];
  }
}

async function setup({ githubImpl }) {
  process.env.JWT_SECRET = "test-secret";
  process.env.ENCRYPTION_KEY = "test-encryption-key";
  process.env.NODE_ENV = "test";

  clearServerCache();

  // Stub auth + GitHub before loading routes.
  stubModule(require.resolve("../middleware/requireAuth"), (req, _res, next) => next());
  stubModule(require.resolve("../services/github"), githubImpl);

  const User = require("../models/User");
  const Repository = require("../models/Repository");
  const RepositoryFile = require("../models/RepositoryFile");
  const Issue = require("../models/Issue");
  const repoRoutes = require("../routes/repos");

  const app = express();
  app.use(express.json());
  // Inject a real user doc.
  app.use(async (req, _res, next) => {
    req.user = await User.findOne({ username: "tester" });
    next();
  });
  app.use("/api/repos", repoRoutes);
  app.use((err, _req, res, _next) => {
    res.status(500).json({ error: err.message, stack: err.stack });
  });

  const server = await new Promise((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  return { server, baseUrl, User, Repository, RepositoryFile, Issue };
}

test("ingest: concurrent requests do not duplicate work (second gets 409 while first ingesting)", async (t) => {
  const mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  t.after(async () => {
    await mongoose.disconnect();
    await mongo.stop();
  });

  let releaseTree;
  const treeGate = new Promise((resolve) => { releaseTree = resolve; });

  const github = {
    getRepo: async () => ({
      id: "123",
      owner: "octo",
      name: "demo",
      fullName: "octo/demo",
      description: "",
      language: "JavaScript",
      defaultBranch: "main",
      isPrivate: false,
      topics: [],
      starCount: 0,
      avatarUrl: null,
    }),
    getFileTree: async () => {
      await treeGate; // hold the first ingest mid-flight
      return [{ path: "index.js", type: "blob", size: 20, sha: "sha1" }];
    },
    getBlobContent: async () => "console.log('hi');\n",
    GitHubError: class GitHubError extends Error { constructor(status, message) { super(message); this.status = status; } },
  };

  const { server, baseUrl, User, Repository } = await setup({ githubImpl: github });
  t.after(() => new Promise((r) => server.close(r)));

  await new User({ githubId: "1", username: "tester", avatarUrl: "x", accessToken: "tok" }).save();

  const body = JSON.stringify({ owner: "octo", repo: "demo" });
  const headers = { "Content-Type": "application/json" };

  const p1 = fetch(`${baseUrl}/api/repos/ingest`, { method: "POST", headers, body });
  // wait until first request has claimed ingestion
  await new Promise((r) => setTimeout(r, 300));
  const p2 = fetch(`${baseUrl}/api/repos/ingest`, { method: "POST", headers, body });

  const r2 = await p2;
  const d2 = await r2.json();
  assert.equal(r2.status, 409, JSON.stringify(d2));
  assert.match(d2.error, /already|in progress|ingest/i);

  releaseTree();
  const r1 = await p1;
  const d1 = await r1.json();
  assert.equal(r1.status, 201, JSON.stringify(d1));
  assert.equal(d1.repository.status, "complete");

  const repos = await Repository.find({}).lean();
  assert.equal(repos.length, 1);
});

test("ingest: mid-run failure preserves previous active files (versioned swap)", async (t) => {
  const mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  t.after(async () => {
    await mongoose.disconnect();
    await mongo.stop();
  });

  let mode = "ok";
  const github = {
    getRepo: async () => ({
      id: "123",
      owner: "octo",
      name: "demo",
      fullName: "octo/demo",
      description: "",
      language: "JavaScript",
      defaultBranch: "main",
      isPrivate: false,
      topics: [],
      starCount: 0,
      avatarUrl: null,
    }),
    getFileTree: async () => [
      { path: "a.js", type: "blob", size: 10, sha: "sha-a" },
      { path: "b.js", type: "blob", size: 10, sha: "sha-b" },
    ],
    getBlobContent: async (_t, _o, _r, sha) => {
      if (mode === "fail" && sha === "sha-b") throw new Error("GitHub blob fetch failed");
      return `// ${sha}\n`;
    },
    GitHubError: class GitHubError extends Error { constructor(status, message) { super(message); this.status = status; } },
  };

  const { server, baseUrl, User, Repository, RepositoryFile } = await setup({ githubImpl: github });
  t.after(() => new Promise((r) => server.close(r)));

  await new User({ githubId: "1", username: "tester", avatarUrl: "x", accessToken: "tok" }).save();
  const body = JSON.stringify({ owner: "octo", repo: "demo" });
  const headers = { "Content-Type": "application/json" };

  // First ingest succeeds.
  const r1 = await fetch(`${baseUrl}/api/repos/ingest`, { method: "POST", headers, body });
  const d1 = await r1.json();
  assert.equal(r1.status, 201, JSON.stringify(d1));
  assert.equal(d1.repository.fileCount, 2);

  const filesBefore = await RepositoryFile.find({ repositoryId: d1.repository.id }).lean();
  assert.equal(filesBefore.length, 2);
  const beforeContents = filesBefore.map((f) => f.content).sort();

  // Second ingest fails mid-run.
  mode = "fail";
  const r2 = await fetch(`${baseUrl}/api/repos/ingest`, { method: "POST", headers, body });
  const d2 = await r2.json();
  assert.equal(r2.status, 500, JSON.stringify(d2));

  // Old active files must still be intact.
  const repo = await Repository.findById(d1.repository.id).lean();
  assert.notEqual(repo.status, "ingesting");
  assert.equal(repo.fileCount, 2);

  const filesAfter = await RepositoryFile.find({ repositoryId: d1.repository.id }).lean();
  const activeVersion = repo.activeIngestionVersion ?? 0;
  const activeFiles = filesAfter.filter((f) => (f.ingestionVersion ?? 0) === activeVersion);
  assert.equal(activeFiles.length, 2);
  assert.deepEqual(activeFiles.map((f) => f.content).sort(), beforeContents);
  // Failure released the claim: the previously-complete repo is usable again,
  // and a retry is not blocked by a stuck "ingesting" status.
  assert.equal(repo.status, "complete");
});

test("ingest: re-ingesting a legacy repository replaces pre-versioning files", async (t) => {
  const mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  t.after(async () => {
    await mongoose.disconnect();
    await mongo.stop();
  });

  const github = {
    getRepo: async () => ({
      id: "123",
      owner: "octo",
      name: "demo",
      fullName: "octo/demo",
      description: "",
      language: "JavaScript",
      defaultBranch: "main",
      isPrivate: false,
      topics: [],
      starCount: 0,
      avatarUrl: null,
    }),
    getFileTree: async () => [
      { path: "src/legacy.js", type: "blob", size: 12, sha: "sha-new" },
      { path: "src/added.js", type: "blob", size: 8, sha: "sha-added" },
    ],
    getBlobContent: async (_t, _o, _r, sha) => `// ${sha}\n`,
    getFileContent: async () => {
      throw new Error("should not be called for stored files");
    },
    GitHubError: class GitHubError extends Error { constructor(status, message) { super(message); this.status = status; } },
  };

  const { server, baseUrl, User, Repository, RepositoryFile } = await setup({ githubImpl: github });
  t.after(() => new Promise((r) => server.close(r)));

  const user = await new User({ githubId: "1", username: "tester", avatarUrl: "x", accessToken: "tok" }).save();
  const repo = await new Repository({
    ownerUserId: user._id,
    githubRepoId: "123",
    owner: "octo",
    name: "demo",
    fullName: "octo/demo",
    status: "complete",
    fileCount: 1,
  }).save();

  // Pre-versioning file: raw insert with NO ingestionVersion field at all.
  await RepositoryFile.collection.insertOne({
    repositoryId: repo._id,
    path: "src/legacy.js",
    type: "file",
    size: 13,
    content: "// legacy content\n",
    createdAt: new Date(),
    updatedAt: new Date(),
  });

  // Reads must see the legacy file: file list and by-path lookup.
  const listRes = await fetch(`${baseUrl}/api/repos/${repo._id}`);
  const listData = await listRes.json();
  assert.equal(listRes.status, 200);
  assert.deepEqual(listData.files.map((f) => f.path), ["src/legacy.js"]);

  const byPathRes = await fetch(`${baseUrl}/api/repos/${repo._id}/files/by-path?path=${encodeURIComponent("src/legacy.js")}`);
  const byPathData = await byPathRes.json();
  assert.equal(byPathRes.status, 200, JSON.stringify(byPathData));
  assert.equal(byPathData.file.content, "// legacy content\n");

  // Re-ingest: succeeds, switches to version 1, and deletes the legacy doc.
  const ingestRes = await fetch(`${baseUrl}/api/repos/ingest`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ owner: "octo", repo: "demo" }),
  });
  const ingestData = await ingestRes.json();
  assert.equal(ingestRes.status, 201, JSON.stringify(ingestData));
  assert.equal(ingestData.repository.fileCount, 2);

  const rawFiles = await RepositoryFile.collection.find({ repositoryId: repo._id }).toArray();
  assert.equal(rawFiles.length, 2);
  assert.ok(rawFiles.every((f) => f.ingestionVersion === 1), JSON.stringify(rawFiles.map((f) => f.ingestionVersion)));
  assert.deepEqual(rawFiles.map((f) => f.content).sort(), ["// sha-added\n", "// sha-new\n"]);

  const afterRes = await fetch(
    `${baseUrl}/api/repos/${repo._id}/files/by-path?path=${encodeURIComponent("src/legacy.js")}`
  );
  const afterData = await afterRes.json();
  assert.equal(afterRes.status, 200, JSON.stringify(afterData));
  assert.equal(afterData.file.content, "// sha-new\n");
});

test("files/by-path: a purged file is re-fetched and re-cached under the active version", async (t) => {
  const mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  t.after(async () => {
    await mongoose.disconnect();
    await mongo.stop();
  });

  let refetchCalls = 0;
  const github = {
    getRepo: async () => ({
      id: "123",
      owner: "octo",
      name: "demo",
      fullName: "octo/demo",
      description: "",
      language: "JavaScript",
      defaultBranch: "main",
      isPrivate: false,
      topics: [],
      starCount: 0,
      avatarUrl: null,
    }),
    getFileTree: async () => [{ path: "index.js", type: "blob", size: 10, sha: "sha1" }],
    getBlobContent: async () => "// original\n",
    getFileContent: async () => {
      refetchCalls += 1;
      return "// refetched from github\n";
    },
    GitHubError: class GitHubError extends Error { constructor(status, message) { super(message); this.status = status; } },
  };

  const { server, baseUrl, User, Repository, RepositoryFile } = await setup({ githubImpl: github });
  t.after(() => new Promise((r) => server.close(r)));

  await new User({ githubId: "1", username: "tester", avatarUrl: "x", accessToken: "tok" }).save();

  const ingestRes = await fetch(`${baseUrl}/api/repos/ingest`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ owner: "octo", repo: "demo" }),
  });
  const ingestData = await ingestRes.json();
  assert.equal(ingestRes.status, 201, JSON.stringify(ingestData));
  const repoId = ingestData.repository.id;

  // Simulate embedding purge of the active file.
  await RepositoryFile.deleteMany({ repositoryId: repoId });

  const firstRes = await fetch(`${baseUrl}/api/repos/${repoId}/files/by-path?path=index.js`);
  const firstData = await firstRes.json();
  assert.equal(firstRes.status, 200, JSON.stringify(firstData));
  assert.equal(firstData.file.content, "// refetched from github\n");
  assert.equal(refetchCalls, 1);

  // Re-cached under the active version (1), not as an unversioned/legacy doc.
  const cached = await RepositoryFile.collection.find({ repositoryId: new mongoose.Types.ObjectId(repoId) }).toArray();
  assert.equal(cached.length, 1);
  assert.equal(cached[0].ingestionVersion, 1);

  // Second read is served from cache (no extra GitHub fetch).
  const secondRes = await fetch(`${baseUrl}/api/repos/${repoId}/files/by-path?path=index.js`);
  const secondData = await secondRes.json();
  assert.equal(secondRes.status, 200, JSON.stringify(secondData));
  assert.equal(secondData.file.content, "// refetched from github\n");
  assert.equal(refetchCalls, 1);

  // Repository record itself is untouched by the re-cache.
  const repo = await Repository.findById(repoId).lean();
  assert.equal(repo.activeIngestionVersion, 1);
});

test("issues: severity accepts a comma list (important = high,medium)", async (t) => {
  const mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  t.after(async () => {
    await mongoose.disconnect();
    await mongo.stop();
  });

  const github = {
    getRepo: async () => ({ id: "123" }),
    getFileTree: async () => [],
    getBlobContent: async () => "",
    GitHubError: class GitHubError extends Error { constructor(status, message) { super(message); this.status = status; } },
  };

  const { server, baseUrl, User, Repository, Issue } = await setup({ githubImpl: github });
  t.after(() => new Promise((r) => server.close(r)));

  const user = await new User({ githubId: "1", username: "tester", avatarUrl: "x", accessToken: "tok" }).save();
  const repo = await new Repository({
    ownerUserId: user._id,
    githubRepoId: "123",
    owner: "octo",
    name: "demo",
    fullName: "octo/demo",
    status: "complete",
  }).save();

  for (const severity of ["high", "medium", "low"]) {
    await new Issue({
      repositoryId: repo._id,
      type: "lint",
      severity,
      filePath: "a.js",
      message: `a ${severity} issue`,
      detail: {},
    }).save();
  }

  const important = await fetch(`${baseUrl}/api/repos/${repo._id}/issues?severity=high,medium`);
  const importantData = await important.json();
  assert.equal(important.status, 200, JSON.stringify(importantData));
  assert.equal(importantData.total, 2);
  assert.deepEqual(
    importantData.issues.map((i) => i.severity).sort(),
    ["high", "medium"]
  );

  const highOnly = await fetch(`${baseUrl}/api/repos/${repo._id}/issues?severity=high`);
  const highData = await highOnly.json();
  assert.equal(highData.total, 1);
  assert.equal(highData.issues[0].severity, "high");
});

test("analyze: returns 202 and completes in the background", async (t) => {
  const mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  t.after(async () => {
    await mongoose.disconnect();
    await mongo.stop();
  });

  const github = {
    getRepo: async () => ({ id: "123" }),
    getFileTree: async () => [],
    getBlobContent: async () => "",
    getFileContent: async () => {
      throw new Error("content is stored, should not refetch");
    },
    GitHubError: class GitHubError extends Error { constructor(status, message) { super(message); this.status = status; } },
  };

  const { server, baseUrl, User, Repository, RepositoryFile } = await setup({ githubImpl: github });
  t.after(() => new Promise((r) => server.close(r)));

  const user = await new User({ githubId: "1", username: "tester", avatarUrl: "x", accessToken: "tok" }).save();
  const repo = await new Repository({
    ownerUserId: user._id,
    githubRepoId: "123",
    owner: "octo",
    name: "demo",
    fullName: "octo/demo",
    status: "complete",
  }).save();
  await new RepositoryFile({
    repositoryId: repo._id,
    path: "index.js",
    type: "file",
    size: 24,
    content: "function add(a, b) { return a + b; }\n",
  }).save();

  const res = await fetch(`${baseUrl}/api/repos/${repo._id}/analyze`, { method: "POST" });
  const data = await res.json();
  assert.equal(res.status, 202, JSON.stringify(data));
  assert.equal(data.status, "analyzing");

  // Poll like the UI does until the background job completes.
  let analysis = null;
  for (let i = 0; i < 40; i++) {
    const poll = await fetch(`${baseUrl}/api/repos/${repo._id}/analysis`);
    analysis = await poll.json();
    if (analysis.repository.analysisStatus === "complete") break;
    await new Promise((r) => setTimeout(r, 250));
  }
  assert.equal(analysis.repository.analysisStatus, "complete");
  assert.equal(analysis.summary.analyzedFiles, 1);
  assert.equal(analysis.files.length, 1);
});

test("ingest: blobs fetch with concurrency 5, enforce MAX_FILE_BYTES and preserve order", async (t) => {
  const mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  t.after(async () => {
    await mongoose.disconnect();
    await mongo.stop();
  });

  process.env.INGEST_BLOB_CONCURRENCY = "5";
  const tree = Array.from({ length: 20 }, (_, i) => ({
    path: `file-${String(i).padStart(2, "0")}.js`,
    type: "blob",
    size: 12,
    sha: `sha-${i}`,
  }));
  // One oversized file must be skipped before any blob fetch.
  tree.push({ path: "huge.js", type: "blob", size: 600 * 1024, sha: "sha-huge" });

  const fetched = [];
  let inFlight = 0;
  let maxInFlight = 0;
  const github = {
    getRepo: async () => ({
      id: "123",
      owner: "octo",
      name: "demo",
      fullName: "octo/demo",
      description: "",
      language: "JavaScript",
      defaultBranch: "main",
      isPrivate: false,
      topics: [],
      starCount: 0,
      avatarUrl: null,
    }),
    getFileTree: async () => tree,
    getBlobContent: async (_token, _owner, _repo, sha) => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      fetched.push(sha);
      await new Promise((r) => setTimeout(r, 25));
      inFlight--;
      return `// ${sha}\n`;
    },
    GitHubError: class GitHubError extends Error { constructor(status, message) { super(message); this.status = status; } },
  };

  const { server, baseUrl, User, Repository, RepositoryFile } = await setup({ githubImpl: github });
  t.after(() => new Promise((r) => server.close(r)));
  await new User({ githubId: "1", username: "tester", avatarUrl: "x", accessToken: "tok" }).save();

  const res = await fetch(`${baseUrl}/api/repos/ingest`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ owner: "octo", repo: "demo" }),
  });
  const data = await res.json();
  assert.equal(res.status, 201, JSON.stringify(data));
  assert.equal(data.repository.fileCount, 20);
  assert.equal(fetched.length, 20);
  assert.ok(!fetched.includes("sha-huge"), "oversized file must not be fetched");
  assert.equal(maxInFlight, 5, `expected concurrency 5, saw ${maxInFlight}`);

  const stored = await RepositoryFile.find({ repositoryId: data.repository.id }).sort({ path: 1 }).lean();
  assert.equal(stored.length, 20);
  assert.deepEqual(stored.map((f) => f.path), tree.slice(0, 20).map((f) => f.path));
  assert.ok(stored.every((f) => f.ingestionVersion === 1));
  const repo = await Repository.findById(data.repository.id).lean();
  assert.equal(repo.status, "complete");
});

test("ingest: blob failure releases claim and keeps previous active files", async (t) => {
  const mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  t.after(async () => {
    await mongoose.disconnect();
    await mongo.stop();
  });

  let failBlobs = false;
  const github = {
    getRepo: async () => ({
      id: "123",
      owner: "octo",
      name: "demo",
      fullName: "octo/demo",
      description: "",
      language: "JavaScript",
      defaultBranch: "main",
      isPrivate: false,
      topics: [],
      starCount: 0,
      avatarUrl: null,
    }),
    getFileTree: async () => [
      { path: "index.js", type: "blob", size: 10, sha: "sha-1" },
      { path: "other.js", type: "blob", size: 10, sha: "sha-2" },
    ],
    getBlobContent: async (_token, _owner, _repo, sha) => {
      if (failBlobs && sha === "sha-2") throw new Error("simulated blob fetch failure");
      return `// ${sha}\n`;
    },
    GitHubError: class GitHubError extends Error { constructor(status, message) { super(message); this.status = status; } },
  };

  const { server, baseUrl, User, Repository, RepositoryFile } = await setup({ githubImpl: github });
  t.after(() => new Promise((r) => server.close(r)));
  await new User({ githubId: "1", username: "tester", avatarUrl: "x", accessToken: "tok" }).save();

  const body = JSON.stringify({ owner: "octo", repo: "demo" });
  const headers = { "Content-Type": "application/json" };
  const first = await fetch(`${baseUrl}/api/repos/ingest`, { method: "POST", headers, body });
  const firstData = await first.json();
  assert.equal(first.status, 201, JSON.stringify(firstData));

  failBlobs = true;
  const second = await fetch(`${baseUrl}/api/repos/ingest`, { method: "POST", headers, body });
  assert.equal(second.status, 500);

  const repo = await Repository.findById(firstData.repository.id).lean();
  assert.equal(repo.status, "complete");
  assert.equal(repo.activeIngestionVersion, 1);
  assert.match(repo.errorMessage, /simulated blob fetch failure/);

  const stored = await RepositoryFile.find({ repositoryId: repo._id }).lean();
  assert.equal(stored.length, 2);
  assert.ok(stored.every((f) => f.ingestionVersion === 1));
});
