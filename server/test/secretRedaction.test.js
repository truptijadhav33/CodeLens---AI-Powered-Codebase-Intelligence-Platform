const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const mongoose = require("mongoose");
const path = require("node:path");
const { MongoMemoryServer } = require("mongodb-memory-server");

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

test("S1: filterRepoFiles skips credential files but keeps .env.example and source files", () => {
  const { filterRepoFiles } = require("../services/repoFilter");
  const entries = [
    ".npmrc",
    "packages/a/.npmrc",
    ".env",
    ".env.local",
    ".env.production",
    "config/.env",
    ".pypirc",
    ".netrc",
    ".htpasswd",
    "secrets/id_rsa",
    "certs/server.key",
    "certs/server.pem",
    "config/credentials.json",
    "service-account.json",
    ".env.example",
    "src/app.js",
    "README.md",
  ].map((p) => ({ path: p, type: "blob", size: 10, sha: "sha" }));

  const kept = filterRepoFiles(entries).map((e) => e.path);
  assert.deepEqual(kept, [".env.example", "src/app.js", "README.md"]);
});

test("S1: redactSecrets removes token formats, named assignments, PEM keys and URI credentials", () => {
  const { redactSecrets } = require("../services/secretRedaction");
  const input = [
    'const GEMINI_API_KEY = "AIzaSyD1234567890abcdefghijklmnopqrstu";',
    'const token = "ghp_1234567890abcdefghijklmnopqrstuvwxyz";',
    'aws_access_key_id = AKIA1234567890ABCDEF',
    'password: "s3cr3t-p@ss"',
    'Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abc123def456',
    'const db = "mongodb+srv://admin:hunter2@cluster.example.com/app";',
    "-----BEGIN RSA PRIVATE KEY-----",
    "MIIEowIBAAKCAQEA0Z3VS5JJcds3xfn/ygWyF8PbnGy0AHB",
    "-----END RSA PRIVATE KEY-----",
    "const GREETING = 'hello world';",
    "GEMINI_API_KEY=your-api-key-here",
  ].join("\n");

  const out = redactSecrets(input);
  assert.ok(!out.includes("AIzaSyD1234567890"), "Gemini key must be redacted");
  assert.ok(!out.includes("ghp_1234567890"), "GitHub token must be redacted");
  assert.ok(!out.includes("AKIA1234567890ABCDEF"), "AWS key must be redacted");
  assert.ok(!out.includes("s3cr3t-p@ss"), "password must be redacted");
  assert.ok(!out.includes("eyJhbGciOiJIUzI1NiJ9"), "JWT must be redacted");
  assert.ok(!out.includes("hunter2"), "URI password must be redacted");
  assert.ok(!out.includes("MIIEowIBAAKCAQEA"), "PEM body must be redacted");
  assert.ok(out.includes("const GREETING = 'hello world';"), "normal code preserved");
  assert.ok(out.includes("GEMINI_API_KEY=your-api-key-here"), "placeholder preserved");
  assert.equal(redactSecrets(null), null);
  assert.equal(redactSecrets(""), "");
});

test("S1: doc prompts redact secrets from untrusted context", () => {
  const { buildSectionPrompt } = require("../services/docGenerator");
  const ctx = {
    contextText: '## README\nAPI_KEY=AIzaSyD1234567890abcdefghijklmnopqrstu\nconst password = "letmein123";',
    sourceFiles: ["README.md"],
  };
  for (const section of ["overview", "architecture", "api", "modules", "setup", "contributing"]) {
    const prompt = buildSectionPrompt(section, ctx);
    assert.ok(!prompt.includes("AIzaSyD1234567890"), `${section} leaked Gemini key`);
    assert.ok(!prompt.includes("letmein123"), `${section} leaked password`);
  }
});

test("S1: ingest skips credential files, redacts stored source, and embeds only redacted chunks", async (t) => {
  const mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  t.after(async () => {
    await mongoose.disconnect();
    await mongo.stop();
  });

  clearServerCache();
  process.env.JWT_SECRET = "test-secret";
  process.env.ENCRYPTION_KEY = "test-encryption-key";
  process.env.NODE_ENV = "test";
  process.env.GEMINI_API_KEY = "test-gemini-key";
  const testUserId = new mongoose.Types.ObjectId();

  stubModule(require.resolve("../middleware/requireAuth"), (req, _res, next) => {
    req.user = { _id: testUserId, accessToken: "gho_testtoken", username: "tester" };
    next();
  });
  stubModule(require.resolve("../services/github"), {
    GitHubError: class GitHubError extends Error {
      constructor(status, message) {
        super(message);
        this.status = status;
      }
    },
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
    }),
    getFileTree: async () => [
      { path: ".npmrc", type: "blob", size: 60, sha: "sha-npmrc" },
      { path: "config/.env", type: "blob", size: 60, sha: "sha-env" },
      { path: "src/config.js", type: "blob", size: 120, sha: "sha-config" },
      { path: "README.md", type: "blob", size: 60, sha: "sha-readme" },
    ],
    getBlobContent: async (_token, _owner, _repo, sha) => {
      const blobs = {
        "sha-npmrc": "//registry.npmjs.org/:_authToken=npm_1234567890abcdefghijklmnop\n",
        "sha-env": "GEMINI_API_KEY=AIzaSyD1234567890abcdefghijklmnopqrstu\n",
        "sha-config": 'export const GEMINI_API_KEY = "AIzaSyD1234567890abcdefghijklmnopqrstu";\nexport const host = "example.com";\n',
        "sha-readme": "# Demo\nGEMINI_API_KEY=AIzaSyD1234567890abcdefghijklmnopqrstu\n",
      };
      return blobs[sha];
    },
  });

  // Capture the exact text sent to Gemini's embedding endpoint.
  const embeddedTexts = [];
  const originalFetch = global.fetch;
  global.fetch = async (url, options) => {
    if (String(url).includes("batchEmbedContents")) {
      const body = JSON.parse(options.body);
      embeddedTexts.push(...body.requests.map((r) => r.content.parts[0].text));
      return {
        ok: true,
        json: async () => ({
          embeddings: body.requests.map(() => ({ values: new Array(768).fill(0.01) })),
        }),
      };
    }
    return originalFetch(url, options);
  };
  t.after(() => { global.fetch = originalFetch; });

  const repoRoutes = require("../routes/repos");
  const RepositoryFile = require("../models/RepositoryFile");
  const Chunk = require("../models/Chunk");
  const app = express();
  app.use(express.json());
  app.use("/api/repos", repoRoutes);
  app.use((err, _req, res, _next) => res.status(500).json({ error: err.message }));
  const server = await new Promise((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  t.after(() => new Promise((r) => server.close(r)));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  const res = await fetch(`${baseUrl}/api/repos/ingest`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ owner: "octo", repo: "demo" }),
  });
  const ingestBody = await res.json();
  assert.equal(res.status, 201, JSON.stringify(ingestBody));
  const { repository } = ingestBody;

  const files = await RepositoryFile.find({ repositoryId: repository.id }).lean();
  const paths = files.map((f) => f.path).sort();
  assert.deepEqual(paths, ["README.md", "src/config.js"]);
  const secret = "AIzaSyD1234567890abcdefghijklmnopqrstu";
  for (const f of files) {
    assert.ok(!f.content.includes(secret), `stored file ${f.path} leaked secret`);
    assert.ok(!f.content.includes("npm_1234567890"), `stored file ${f.path} leaked npm token`);
  }

  const embedRes = await fetch(`${baseUrl}/api/repos/${repository.id}/embed`, { method: "POST" });
  const embedBody = await embedRes.json();
  assert.equal(embedRes.status, 202, JSON.stringify(embedBody));
  // Wait for the background embedding job to finish.
  let status;
  for (let i = 0; i < 50; i++) {
    status = await fetch(`${baseUrl}/api/repos/${repository.id}/embed-status`).then((r) => r.json());
    if (status.embeddingStatus === "complete" || status.embeddingStatus === "failed") break;
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.equal(status.embeddingStatus, "complete", status.embeddingError || "job did not finish");

  const chunks = await Chunk.find({ repositoryId: new mongoose.Types.ObjectId(repository.id) }).lean();
  assert.ok(chunks.length > 0, `expected chunks for ${repository.id}; embedding count ${status.embeddingCount}`);
  for (const c of chunks) {
    assert.ok(!c.content.includes(secret), `stored chunk ${c.path} leaked secret`);
  }
  assert.ok(embeddedTexts.length > 0);
  for (const text of embeddedTexts) {
    assert.ok(!text.includes(secret), "text sent to Gemini embedding leaked secret");
  }
});
