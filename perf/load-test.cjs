/**
 * Localhost-only load + probe harness. Does NOT modify app code.
 *
 * - Boots the real server (server/index.js) as a child process on 127.0.0.1.
 * - Uses an in-memory MongoDB (mongodb-memory-server from server/node_modules);
 *   the child's env MONGODB_URI is set explicitly so server/.env (dotenv
 *   non-overriding) cannot point it at a real Atlas cluster.
 * - Seeds one user + one repository with a realistic document volume.
 * - Read routes only => no GitHub/Gemini calls are made.
 * - --probe-only: cross-user access, bad pagination, NoSQL-operator and
 *   header/CORS probes instead of load runs.
 * - --seed-only: prints BASE_URL/REPO_ID/COOKIE for use with perf/k6.js,
 *   then keeps running until Ctrl-C (needed because the DB is in-memory).
 *
 * Usage:
 *   node perf/load-test.cjs [--probe-only|--seed-only] [--duration=8]
 *   npm --prefix perf run load
 */
const { spawn } = require("node:child_process");
const path = require("node:path");

const ROOT = path.resolve(__dirname, "..");
const PORT = 5055;
const BASE_URL = `http://127.0.0.1:${PORT}`;
const DURATION = Number((process.argv.find((a) => a.startsWith("--duration=")) || "").split("=")[1] || 8);
const PROBE_ONLY = process.argv.includes("--probe-only");
const SEED_ONLY = process.argv.includes("--seed-only");

// mongodb-memory-server is a server devDependency; reuse it, no new dep.
const { MongoMemoryServer } = require(path.join(ROOT, "server", "node_modules", "mongodb-memory-server"));
const mongoose = require(path.join(ROOT, "server", "node_modules", "mongoose"));
const jwt = require(path.join(ROOT, "server", "node_modules", "jsonwebtoken"));

async function waitForHealth(timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${BASE_URL}/api/health`);
      if (res.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error("server did not become healthy in time");
}

function makeFileContent(i) {
  const body = Array.from({ length: 40 }, (_, l) => `function fn${i}_${l}() { return ${l}; }`).join("\n");
  return `// src/file${i}.js\n${body}\n`;
}

async function seed(uri) {
  await mongoose.connect(uri);
  const db = mongoose.connection.db;
  const repoId = new mongoose.Types.ObjectId();
  const userA = new mongoose.Types.ObjectId();
  const userB = new mongoose.Types.ObjectId();
  const now = new Date();

  await db.collection("users").insertMany([
    { _id: userA, githubId: "111", username: "owner-a", avatarUrl: "", accessToken: "mock", createdAt: now, updatedAt: now },
    { _id: userB, githubId: "222", username: "attacker-b", avatarUrl: "", accessToken: "mock", createdAt: now, updatedAt: now },
  ]);
  await db.collection("repositories").insertOne({
    _id: repoId,
    ownerUserId: userA,
    githubRepoId: "999",
    owner: "octo",
    name: "demo",
    fullName: "octo/demo",
    description: "seeded",
    language: "JavaScript",
    defaultBranch: "main",
    isPrivate: false,
    topics: [],
    starCount: 1,
    fileCount: 200,
    totalSizeBytes: 200 * 1500,
    status: "complete",
    activeIngestionVersion: 1,
    analysisStatus: "complete",
    embeddingStatus: "complete",
    embeddingCount: 500,
    ingestedAt: now,
    createdAt: now,
    updatedAt: now,
  });

  const files = [];
  const analyses = [];
  for (let i = 0; i < 200; i++) {
    files.push({
      repositoryId: repoId,
      ingestionVersion: 1,
      path: `src/file${i}.js`,
      type: "file",
      size: 1500,
      content: makeFileContent(i),
      createdAt: now,
      updatedAt: now,
    });
    analyses.push({
      repositoryId: repoId,
      path: `src/file${i}.js`,
      language: "js",
      imports: [`./file${(i + 1) % 200}.js`, "express"],
      exports: [`fn${i}_0`],
      functions: Array.from({ length: 10 }, (_, f) => ({ name: `fn${i}_${f}`, line: f * 3 + 1, complexity: 2 })),
      classes: [],
      lintIssues: [{ ruleId: "no-unused-vars", severity: "warning", message: "unused", line: 1, column: 1 }],
      complexityScore: 20,
      linesOfCode: 40,
      status: "analyzed",
      analyzedAt: now,
      createdAt: now,
      updatedAt: now,
    });
  }
  await db.collection("repositoryfiles").insertMany(files);
  await db.collection("fileanalyses").insertMany(analyses);

  const issues = [];
  for (let i = 0; i < 1000; i++) {
    issues.push({
      repositoryId: repoId,
      type: ["lint", "complexity", "missing-test"][i % 3],
      severity: ["high", "medium", "low"][i % 3],
      filePath: `src/file${i % 200}.js`,
      message: `issue ${i}`,
      detail: {},
      createdAt: new Date(now.getTime() + i * 1000),
      updatedAt: now,
    });
  }
  await db.collection("issues").insertMany(issues);

  const chunks = [];
  for (let i = 0; i < 500; i++) {
    chunks.push({
      repositoryId: repoId,
      path: `src/file${i % 200}.js`,
      chunkIndex: Math.floor(i / 200),
      content: makeFileContent(i % 200),
      tokenCount: 400,
      createdAt: now,
      updatedAt: now,
    });
  }
  await db.collection("chunks").insertMany(chunks);

  await db.collection("documentations").insertMany(
    ["overview", "architecture", "api", "modules", "setup", "contributing"].map((sectionType) => ({
      repositoryId: repoId,
      sectionType,
      content: "# seeded\n".repeat(50),
      sourceFiles: [],
      generatedAt: now,
      createdAt: now,
      updatedAt: now,
    }))
  );
  await db.collection("chatmessages").insertMany(
    Array.from({ length: 100 }, (_, i) => ({
      repositoryId: repoId,
      userId: userA,
      role: i % 2 ? "assistant" : "user",
      content: `message ${i}`,
      sourceFiles: [],
      createdAt: new Date(now.getTime() + i * 1000),
      updatedAt: now,
    }))
  );

  const secret = "perf-test-secret";
  const cookieA = `token=${jwt.sign({ sub: String(userA), githubId: "111", username: "owner-a" }, secret, { expiresIn: "1h" })}`;
  const cookieB = `token=${jwt.sign({ sub: String(userB), githubId: "222", username: "attacker-b" }, secret, { expiresIn: "1h" })}`;
  return { repoId: String(repoId), cookieA, cookieB };
}

async function probe(baseUrl, { repoId, cookieA, cookieB }) {
  const out = [];
  const show = (label, status, body) => out.push(`${label}: HTTP ${status} ${String(body).slice(0, 160)}`);
  const get = async (p, cookie) => {
    const res = await fetch(`${baseUrl}${p}`, { headers: cookie ? { Cookie: cookie } : {}, redirect: "manual" });
    return [res.status, await res.text(), res.headers];
  };

  let [s, b] = await get(`/api/repos/${repoId}`, cookieA);
  show("owner GET /:id", s, b);
  [s, b] = await get(`/api/repos/${repoId}`, cookieB);
  show("OTHER USER GET /:id (cross-user, expect 404)", s, b);
  [s, b] = await get(`/api/repos/${repoId}/dashboard`, cookieB);
  show("OTHER USER GET /:id/dashboard (expect 404)", s, b);
  [s, b] = await get(`/api/repos/${repoId}`, null);
  show("unauthenticated GET /:id (expect 401)", s, b);
  [s, b] = await get(`/api/repos/${repoId}/chat-history?page=abc&limit=xyz`, cookieA);
  show("bad pagination page=abc&limit=xyz", s, b);
  [s, b] = await get(`/api/repos/${repoId}/issues?type[$ne]=lint`, cookieA);
  show("NoSQL operator in query type[$ne]", s, b);
  [s, b] = await get(`/api/repos/${repoId}/issues?severity[$gt]=`, cookieA);
  show("NoSQL operator in query severity[$gt]", s, b);

  const health = await fetch(`${baseUrl}/api/health`);
  out.push(`GET /api/health headers: content-type=${health.headers.get("content-type")} x-content-type-options=${health.headers.get("x-content-type-options")} cache-control=${health.headers.get("cache-control")}`);

  const pre = await fetch(`${baseUrl}/api/repos/mine`, {
    method: "OPTIONS",
    headers: {
      Origin: "http://evil.example.com",
      "Access-Control-Request-Method": "GET",
      "Access-Control-Request-Headers": "content-type",
    },
  });
  out.push(`CORS preflight from http://evil.example.com: HTTP ${pre.status} access-control-allow-origin=${pre.headers.get("access-control-allow-origin")}`);

  const badOrigin = await fetch(`${baseUrl}/api/repos/mine`, {
    headers: { Cookie: cookieA, Origin: "http://evil.example.com" },
  });
  out.push(`GET /mine with foreign Origin: HTTP ${badOrigin.status} access-control-allow-origin=${badOrigin.headers.get("access-control-allow-origin")}`);

  console.log(out.join("\n"));
}

async function main() {
  const mongo = await MongoMemoryServer.create();
  const uri = mongo.getUri("codelens-perf");
  const childEnv = {
    ...process.env,
    NODE_ENV: "test",
    PORT: String(PORT),
    MONGODB_URI: uri,
    JWT_SECRET: "perf-test-secret",
    ENCRYPTION_KEY: "perf-test-encryption-key",
    CLIENT_ORIGIN: "http://localhost:5173",
    GEMINI_API_KEY: "mock-not-used-read-routes-only",
  };
  const child = spawn(process.execPath, ["index.js"], {
    cwd: path.join(ROOT, "server"),
    env: childEnv,
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stderr.on("data", (d) => process.stderr.write(`[server] ${d}`));

  const cleanup = async () => {
    child.kill();
    await mongoose.disconnect().catch(() => {});
    await mongo.stop().catch(() => {});
  };

  try {
    await waitForHealth();
    const seeded = await seed(uri);
    console.log(`BASE_URL=${BASE_URL}`);
    console.log(`REPO_ID=${seeded.repoId}`);
    console.log(`COOKIE=${seeded.cookieA}`);

    if (PROBE_ONLY) {
      await probe(BASE_URL, seeded);
      return;
    }
    if (SEED_ONLY) {
      console.log("Seed-only mode: server + in-memory DB stay up. Ctrl-C to stop. Use COOKIE/REPO_ID with perf/k6.js.");
      await new Promise(() => {});
      return;
    }

    const autocannon = require("autocannon");
    const routes = [
      ["dashboard", `/api/repos/${seeded.repoId}/dashboard`],
      ["repo-detail", `/api/repos/${seeded.repoId}`],
      ["analysis", `/api/repos/${seeded.repoId}/analysis`],
      ["graph", `/api/repos/${seeded.repoId}/graph`],
      ["issues", `/api/repos/${seeded.repoId}/issues?page=1&limit=50`],
      ["mine", `/api/repos/mine`],
    ];
    const results = [];
    for (const connections of [10, 50, 100]) {
      for (const [name, route] of routes) {
        const result = await autocannon({
          url: `${BASE_URL}${route}`,
          connections,
          duration: DURATION,
          headers: { Cookie: seeded.cookieA },
          pipelining: 1,
        });
        // autocannon v9 exposes p90 / p97.5 / p99 (no p95 bucket).
        const row = {
          route: name,
          connections,
          p90Ms: Math.round(result.latency.p90),
          p97_5Ms: Math.round(result.latency.p97_5),
          p99Ms: Math.round(result.latency.p99),
          avgMs: Math.round(result.latency.average),
          errors: result.errors + (result.non2xx || 0),
          reqPerSec: Math.round(result.requests.average),
          bytesPerSec: result.throughput.average,
        };
        results.push(row);
        console.log(JSON.stringify(row));
      }
    }
    require("node:fs").writeFileSync(
      path.join(__dirname, "results.json"),
      JSON.stringify({ generatedAt: new Date().toISOString(), baseUrl: BASE_URL, durationSec: DURATION, results }, null, 2)
    );
    console.log("\nroute | conn | p90ms | p97.5ms | p99ms | avgms | errors/dur | req/s");
    for (const r of results) {
      console.log(`${r.route} | ${r.connections} | ${r.p90Ms} | ${r.p97_5Ms} | ${r.p99Ms} | ${r.avgMs} | ${r.errors} | ${r.reqPerSec}`);
    }
  } finally {
    await cleanup();
  }
}

main().catch(async (err) => {
  console.error(err);
  process.exitCode = 1;
});
