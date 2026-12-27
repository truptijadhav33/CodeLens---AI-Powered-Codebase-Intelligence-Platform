const express = require("express");
const mongoose = require("mongoose");
const requireAuth = require("../middleware/requireAuth");
const { isGitHubAuthFailure } = require("../middleware/errorHandler");
const Repository = require("../models/Repository");
const RepositoryFile = require("../models/RepositoryFile");
const FileAnalysis = require("../models/FileAnalysis");
const github = require("../services/github");
const { filterRepoFiles } = require("../services/repoFilter");
const { parseFile, getLanguage } = require("../services/codeParser");
const { analyzeFile } = require("../services/complexity");
const { lintContent } = require("../services/lintService");
const { buildDependencyGraph } = require("../services/dependencyGraph");
const Chunk = require("../models/Chunk");
const ChatMessage = require("../models/ChatMessage");
const { isEligibleFile, chunkFile, estimateTokens } = require("../services/chunker");
const {
  embedChunks,
  hashContent,
  GEMINI_EMBED_MODEL,
  EMBEDDING_DIMENSION,
  DailyQuotaError,
} = require("../services/embeddings");
const { retrieveRelevantChunks } = require("../services/retrieval");
const { generateAnswer, explainIssue } = require("../services/gemini");
const { detectIssues } = require("../services/issueDetection");
const Issue = require("../models/Issue");
const Documentation = require("../models/Documentation");
const { SECTION_TYPES, generateSection, docIsFresh } = require("../services/docGenerator");
const { decryptToken } = require("../services/tokenEncryption");
const { validateOwnerRepo } = require("../services/repoValidation");
const { activeVersionFilter } = require("../services/activeFiles");
const { redactSecrets } = require("../services/secretRedaction");

const router = express.Router();

const MAX_REPO_FILES = parseInt(process.env.MAX_REPO_FILES || "1500", 10);
const MAX_REPO_SIZE_MB = parseInt(process.env.MAX_REPO_SIZE_MB || "50", 10);
const MAX_REPO_SIZE_BYTES = MAX_REPO_SIZE_MB * 1024 * 1024;
const MAX_FILE_BYTES = 500 * 1024;
const INSERT_BATCH_SIZE = 100;

const ASK_RATE_LIMIT = 10;
const ASK_WINDOW_MS = 60 * 1000;
const askRateStore = new Map();

const EXPLAIN_RATE_LIMIT = 10;
const EXPLAIN_WINDOW_MS = 60 * 1000;
const explainRateStore = new Map();

const DOCS_RATE_LIMIT = 5;
const DOCS_WINDOW_MS = 60 * 1000;
const docsRateStore = new Map();

// Ingest performs large GitHub fetches + storage writes; lookup consumes GitHub
// API quota. Both are guarded per-user, separately from the Gemini-route limiters
// because neither calls Gemini.
const INGEST_RATE_LIMIT = 10;
const INGEST_WINDOW_MS = 10 * 60 * 1000;
const ingestRateStore = new Map();

const LOOKUP_RATE_LIMIT = 30;
const LOOKUP_WINDOW_MS = 60 * 1000;
const lookupRateStore = new Map();

const SEVERITY_RANK = { high: 0, medium: 1, low: 2 };

function getBlobConcurrency() {
  const parsed = parseInt(process.env.INGEST_BLOB_CONCURRENCY || "5", 10);
  return Number.isFinite(parsed) ? Math.min(Math.max(parsed, 1), 10) : 5;
}

function checkRateLimit(store, userId, limit, windowMs) {
  const key = String(userId);
  const now = Date.now();
  const stamps = (store.get(key) || []).filter((t) => now - t < windowMs);
  if (stamps.length >= limit) return false;
  stamps.push(now);
  store.set(key, stamps);
  return true;
}

function checkAskRateLimit(userId) {
  return checkRateLimit(askRateStore, userId, ASK_RATE_LIMIT, ASK_WINDOW_MS);
}

function checkExplainRateLimit(userId) {
  return checkRateLimit(explainRateStore, userId, EXPLAIN_RATE_LIMIT, EXPLAIN_WINDOW_MS);
}

function checkDocsRateLimit(userId) {
  return checkRateLimit(docsRateStore, userId, DOCS_RATE_LIMIT, DOCS_WINDOW_MS);
}

function checkIngestRateLimit(userId) {
  return checkRateLimit(ingestRateStore, userId, INGEST_RATE_LIMIT, INGEST_WINDOW_MS);
}

function checkLookupRateLimit(userId) {
  return checkRateLimit(lookupRateStore, userId, LOOKUP_RATE_LIMIT, LOOKUP_WINDOW_MS);
}

router.use(requireAuth);

function serializeRepo(doc) {
  return {
    id: String(doc._id),
    owner: doc.owner,
    name: doc.name,
    fullName: doc.fullName,
    description: doc.description,
    language: doc.language,
    defaultBranch: doc.defaultBranch,
    isPrivate: doc.isPrivate,
    topics: doc.topics || [],
    starCount: doc.starCount,
    fileCount: doc.fileCount,
    totalSizeBytes: doc.totalSizeBytes,
    status: doc.status,
    activeIngestionVersion: doc.activeIngestionVersion ?? 0,
    ingestedAt: doc.ingestedAt,
    errorMessage: doc.errorMessage ? "Repository operation failed. Please retry." : null,
    analysisStatus: doc.analysisStatus || "none",
    analysisCompletedAt: doc.analysisCompletedAt,
    analysisError: doc.analysisError ? "Code analysis failed. Please retry." : null,
    embeddingStatus: doc.embeddingStatus || "none",
    embeddingCompletedAt: doc.embeddingCompletedAt,
    embeddingCount: doc.embeddingCount || 0,
    embeddingError: doc.embeddingError ? "Embedding failed. Please retry." : null,
  };
}

function serializeFile(doc) {
  return { id: String(doc._id), path: doc.path, type: doc.type, size: doc.size };
}

async function insertFilesBatch(repoId, files) {
  for (let i = 0; i < files.length; i += INSERT_BATCH_SIZE) {
    const batch = files.slice(i, i + INSERT_BATCH_SIZE);
    await RepositoryFile.insertMany(batch, { ordered: false });
  }
}

function buildAnalysisSummary(analysisDocs, totalFiles) {
  const analyzedFiles = analysisDocs.length;
  const totalLintIssues = analysisDocs.reduce((sum, f) => sum + f.lintIssues.length, 0);
  const averageComplexity =
    analyzedFiles === 0 ? 0 : analysisDocs.reduce((sum, f) => sum + f.complexityScore, 0) / analyzedFiles;
  return {
    totalFiles,
    analyzedFiles,
    unsupportedFiles: Math.max(totalFiles - analyzedFiles, 0),
    totalLintIssues,
    averageComplexity: Math.round(averageComplexity * 100) / 100,
  };
}

function serializeAnalysisFile(doc) {
  return {
    id: String(doc._id),
    path: doc.path,
    language: doc.language,
    linesOfCode: doc.linesOfCode,
    complexityScore: doc.complexityScore,
    lintIssueCount: doc.lintIssues.length,
    status: doc.status,
    parseError: doc.parseError || null,
  };
}

function analysisMessage(summary) {
  if (summary.totalFiles === 0) {
    return "Repository has no ingested files.";
  }
  if (summary.analyzedFiles === 0) {
    return `No JavaScript/TypeScript files found to analyze — ${summary.unsupportedFiles} file(s) skipped as unsupported language.`;
  }
  if (summary.unsupportedFiles > 0) {
    return `${summary.unsupportedFiles} non-JavaScript/TypeScript file(s) skipped (unsupported language).`;
  }
  return null;
}

async function analyzeRepository(repoDoc, token) {
  const repoInfos = await repoFileInfos(repoDoc._id);
  const skippedFiles = [];

  const analysisDocs = [];
  let supportedCount = 0;
  for (const file of repoInfos) {
    const language = getLanguage(file.path);
    if (!language) continue;
    supportedCount += 1;

    let content = file.content;
    if (content == null) {
      // Pure raw source (purged after embedding) — re-fetch it before parsing,
      // since Babel/ESLint need the full file, not chunks.
      const fetched = await refetchFileContent(token, repoDoc, file.path);
      if (!fetched.ok) {
        skippedFiles.push({ path: file.path, reason: SOURCE_REMOVED_REASON });
        continue;
      }
      content = fetched.content;
    }

    const parseResult = parseFile(content, file.path);
    const base = {
      repositoryId: repoDoc._id,
      path: file.path,
      language: parseResult.language,
      linesOfCode: parseResult.linesOfCode || 0,
    };

    if (parseResult.unsupported) {
      continue;
    }
    if (parseResult.parseError) {
      const lint = await lintContent(content, file.path);
      analysisDocs.push({
        ...base,
        status: "parse_error",
        parseError: parseResult.parseError,
        complexityScore: 0,
        lintIssues: lint.lintIssues,
      });
      continue;
    }

    const complexity = analyzeFile(parseResult);
    const lint = await lintContent(content, file.path);
    analysisDocs.push({
      ...base,
      status: "analyzed",
      imports: parseResult.imports,
      exports: parseResult.exports,
      functions: complexity.functions,
      classes: parseResult.classes,
      complexityScore: complexity.complexityScore,
      lintIssues: lint.lintIssues,
      analyzedAt: new Date(),
    });
  }

  const unsupportedFiles = repoInfos.length - supportedCount - skippedFiles.length;

  // Replace stale results from any previous analysis run.
  await FileAnalysis.deleteMany({ repositoryId: repoDoc._id });
  await insertDocsBatch(FileAnalysis, analysisDocs);

  return { analysisDocs, unsupportedFiles, skippedFiles, totalFiles: repoInfos.length };
}

function insertDocsBatch(Model, docs) {
  const tasks = [];
  for (let i = 0; i < docs.length; i += INSERT_BATCH_SIZE) {
    tasks.push(Model.insertMany(docs.slice(i, i + INSERT_BATCH_SIZE), { ordered: false }));
  }
  return Promise.all(tasks);
}

function serializeIssue(doc) {
  return {
    id: String(doc._id),
    type: doc.type,
    severity: doc.severity,
    filePath: doc.filePath,
    relatedFilePath: doc.relatedFilePath || null,
    message: doc.message,
    detail: doc.detail || {},
    aiExplanation: doc.aiExplanation || null,
    aiSuggestion: doc.aiSuggestion || null,
    createdAt: doc.createdAt,
  };
}

async function summarizeIssues(repositoryId) {
  const [typeRows, severityRows] = await Promise.all([
    Issue.aggregate([
      { $match: { repositoryId } },
      { $group: { _id: "$type", count: { $sum: 1 } } },
    ]),
    Issue.aggregate([
      { $match: { repositoryId } },
      { $group: { _id: "$severity", count: { $sum: 1 } } },
    ]),
  ]);
  const byType = {};
  const bySeverity = {};
  for (const r of typeRows) byType[r._id] = r.count;
  for (const r of severityRows) bySeverity[r._id] = r.count;
  const total = Object.values(byType).reduce((sum, n) => sum + n, 0);
  return { total, byType, bySeverity };
}

// Pulls a bounded excerpt of a repository file around the issue's location so
// the AI explanation is grounded in the actual code (no full-file blast).
async function issueExcerpt(repositoryId, filePath, anchorLine) {
  const repo = await Repository.findById(repositoryId).select({ activeIngestionVersion: 1 }).lean();
  const version = repo?.activeIngestionVersion ?? 0;
  const file = await RepositoryFile.findOne({ repositoryId, path: filePath, ...activeVersionFilter(version) }).lean();
  if (!file) return null;
  const lines = file.content.split("\n");
  const center = anchorLine
    ? Math.min(Math.max(anchorLine - 1, 0), Math.max(lines.length - 1, 0))
    : 0;
  const start = Math.max(0, center - 40);
  const end = Math.min(lines.length, center + 80);
  return { path: filePath, excerpt: lines.slice(start, end).join("\n"), startLine: start + 1 };
}

function anchorLineFor(issue) {
  if (issue.type === "lint") return issue.detail?.line || 0;
  if (issue.type === "complexity") return issue.detail?.issueLine || (issue.detail?.functions?.[0]?.line) || 0;
  if (issue.type === "duplication") return issue.detail?.lineA || 0;
  return 0;
}

function splitExplanation(raw) {
  const text = (raw || "").trim();
  const suggestionIdx = text.search(/SUGGESTION\s*:/i);
  if (suggestionIdx === -1) return { explanation: text, suggestion: "" };
  const explanation = text.slice(0, suggestionIdx).replace(/EXPLANATION\s*:/i, "").trim();
  const suggestion = text.slice(suggestionIdx).replace(/SUGGESTION\s*:/i, "").trim();
  return { explanation, suggestion };
}

// Message shown whenever a purged file can no longer be re-fetched from GitHub.
const SOURCE_REMOVED_REASON =
  "Original source was removed after embedding to save storage, and it's no longer fetchable from GitHub (repo may be private, deleted, or access revoked).";

// Re-fetch a single file's raw content from GitHub by path (contents API).
// Returns { ok: true, content, size } or { ok: false } without throwing, so
// callers can fall back gracefully.
async function refetchFileContent(token, repoDoc, path) {
  try {
    const fetchedContent = await github.getFileContent(token, repoDoc.owner, repoDoc.name, path, repoDoc.defaultBranch);
    const content = redactSecrets(fetchedContent);
    return { ok: true, content, size: Buffer.byteLength(content) };
  } catch (err) {
    console.warn(`[refetch] ${repoDoc.fullName} ${path}: ${err.message}`);
    return { ok: false };
  }
}

// The complete set of files a repo knows about: docs still stored in
// RepositoryFile (with content) plus paths that only survive as Chunk docs after
// their raw source was purged (content === null, purged === true).
async function repoFileInfos(repositoryId, activeVersion) {
  let version = activeVersion;
  if (version === undefined) {
    const repo = await Repository.findById(repositoryId).select({ activeIngestionVersion: 1 }).lean();
    version = repo?.activeIngestionVersion ?? 0;
  }
  const [files, chunkPaths] = await Promise.all([
    RepositoryFile.find({ repositoryId, ...activeVersionFilter(version) })
      .select({ path: 1, size: 1, content: 1, ingestionVersion: 1 })
      .lean(),
    Chunk.distinct("path", { repositoryId }),
  ]);
  const byPath = new Map(files.map((f) => [f.path, f]));
  for (const p of chunkPaths) {
    if (!byPath.has(p)) {
      byPath.set(p, { path: p, size: null, content: null, purged: true });
    }
  }
  return [...byPath.values()];
}

// List repositories the user owns or collaborates on (all pages).
router.get("/", async (req, res, next) => {
  try {
    const repos = await github.listRepos(decryptToken(req.user.accessToken));
    res.json({ repos });
  } catch (err) {
    next(err);
  }
});

// Fetch + store raw source content for a repository. Content is stored in the
// RepositoryFile collection (one doc per file) so the Repository document stays
// well under MongoDB's 16MB document cap.
const INGEST_STALE_MS = parseInt(process.env.INGEST_STALE_MS || String(15 * 60 * 1000), 10);

router.post("/ingest", async (req, res, next) => {
  const tIngest = Date.now();
  const { owner, repo } = req.body || {};

  const checked = validateOwnerRepo(owner, repo);
  if (checked.error) {
    return res.status(400).json({ error: checked.error });
  }

  if (!checkIngestRateLimit(req.user._id)) {
    return res.status(429).json({
      error: "Rate limit: max 10 repository ingests per 10 minutes. Please wait.",
    });
  }

  let repoDoc = null;
  let claimedVersion = null;
  let claimedRunId = null;
  let hadExisting = false;
  let previousStatus = null;

  // Release this run's claim without touching any newer run. Restores a
  // previously-complete repository to complete (its active files are intact);
  // otherwise marks the (new/stale) repository failed so it can be retried.
  async function releaseClaim(errorMessage) {
    if (!repoDoc?._id || !claimedRunId) return;
    try {
      if (claimedVersion != null) {
        await RepositoryFile.deleteMany({ repositoryId: repoDoc._id, ingestionVersion: claimedVersion });
      }
      const restoreStatus = hadExisting && previousStatus === "complete" ? "complete" : "failed";
      await Repository.findOneAndUpdate(
        { _id: repoDoc._id, ingestionRunId: claimedRunId, status: "ingesting" },
        { $set: { status: restoreStatus, errorMessage: errorMessage || null } }
      );
    } catch {
      /* best-effort release; stale-claim expiry is the backstop */
    }
  }

  try {
    const token = decryptToken(req.user.accessToken);
    const meta = await github.getRepo(token, checked.owner, checked.repo);

    const existing = await Repository.findOne({ ownerUserId: req.user._id, githubRepoId: meta.id }).lean();
    hadExisting = Boolean(existing);
    previousStatus = existing?.status ?? null;
    const baseVersion = existing?.activeIngestionVersion ?? 0;
    const nextVersion = baseVersion + 1;
    const runId = new mongoose.Types.ObjectId().toString();
    const staleBefore = new Date(Date.now() - INGEST_STALE_MS);

    // Atomically claim the repo for ingestion. Allow claim when: no doc, not
    // currently ingesting, or ingesting but the claim is stale (crashed run).
    const claimed = await Repository.findOneAndUpdate(
      {
        ownerUserId: req.user._id,
        githubRepoId: meta.id,
        $or: [
          { status: { $ne: "ingesting" } },
          { status: "ingesting", ingestStartedAt: { $lt: staleBefore } },
          { status: "ingesting", ingestStartedAt: { $exists: false } },
        ],
      },
      {
        $set: {
          owner: meta.owner,
          name: meta.name,
          fullName: meta.fullName,
          description: meta.description,
          language: meta.language,
          defaultBranch: meta.defaultBranch,
          isPrivate: meta.isPrivate,
          topics: meta.topics,
          starCount: meta.starCount,
          status: "ingesting",
          ingestStartedAt: new Date(),
          ingestionRunId: runId,
          errorMessage: null,
        },
        $setOnInsert: {
          ownerUserId: req.user._id,
          githubRepoId: meta.id,
          activeIngestionVersion: 0,
        },
      },
      { upsert: true, returnDocument: "after" }
    ).catch(async (err) => {
      // Upsert race: another request inserted first. Retry as a plain claim.
      if (err && err.code === 11000) {
        return Repository.findOneAndUpdate(
          {
            ownerUserId: req.user._id,
            githubRepoId: meta.id,
            $or: [
              { status: { $ne: "ingesting" } },
              { status: "ingesting", ingestStartedAt: { $lt: staleBefore } },
              { status: "ingesting", ingestStartedAt: { $exists: false } },
            ],
          },
          {
            $set: {
              owner: meta.owner,
              name: meta.name,
              fullName: meta.fullName,
              description: meta.description,
              language: meta.language,
              defaultBranch: meta.defaultBranch,
              isPrivate: meta.isPrivate,
              topics: meta.topics,
              starCount: meta.starCount,
              status: "ingesting",
              ingestStartedAt: new Date(),
              ingestionRunId: runId,
              errorMessage: null,
            },
          },
          { returnDocument: "after" }
        );
      }
      throw err;
    });

    if (!claimed) {
      // Exists and is actively ingesting (not stale).
      const current = await Repository.findOne({ ownerUserId: req.user._id, githubRepoId: meta.id }).lean();
      if (current && current.status === "ingesting") {
        return res.status(409).json({ error: "Repository ingestion is already in progress. Please wait for it to finish." });
      }
      return res.status(409).json({ error: "Repository ingestion could not be claimed. Please retry." });
    }

    repoDoc = claimed;
    claimedVersion = nextVersion;
    claimedRunId = runId;

    // Claim is held before any expensive GitHub fetch; failures below release it
    // (via the guard returns here or the catch block) so the repo is not stuck.
    const tree = await github.getFileTree(token, checked.owner, checked.repo, meta.defaultBranch);
    const filtered = filterRepoFiles(tree);

    // Guard before fetching any blob content (cheap check using tree sizes).
    if (filtered.length > MAX_REPO_FILES) {
      const message = `Repository has ${filtered.length} source files, exceeding MAX_REPO_FILES=${MAX_REPO_FILES}. Pick a smaller repository.`;
      await releaseClaim(message);
      return res.status(400).json({ error: message });
    }
    const cleanedTotalBytes = filtered.reduce((sum, f) => sum + f.size, 0);
    if (cleanedTotalBytes > MAX_REPO_SIZE_BYTES) {
      const message = `Repository source content is ~${(cleanedTotalBytes / (1024 * 1024)).toFixed(1)} MB, exceeding MAX_REPO_SIZE_MB=${MAX_REPO_SIZE_MB}. Pick a smaller repository.`;
      await releaseClaim(message);
      return res.status(400).json({ error: message });
    }

    // Fetch content before touching existing file docs so a fetch failure does
    // not wipe the previously-ingested files. A bounded worker pool keeps GitHub
    // API pressure predictable (shared rate-limit backoff lives in services/github).
    const tBlobs = Date.now();
    const concurrency = getBlobConcurrency();
    const candidates = [];
    for (const f of filtered) {
      if (f.size > MAX_FILE_BYTES) continue;
      candidates.push(f);
    }
    const skipped = filtered.length - candidates.length;
    const contents = new Array(candidates.length);
    let nextBlob = 0;
    async function fetchWorker() {
      while (nextBlob < candidates.length) {
        const idx = nextBlob++;
        contents[idx] = await github.getBlobContent(token, meta.owner, meta.name, candidates[idx].sha);
      }
    }
    // allSettled lets every in-flight fetch finish before a failure releases
    // the claim, so stray workers cannot keep hitting GitHub afterwards.
    const outcomes = await Promise.allSettled(
      Array.from({ length: Math.min(concurrency, candidates.length) }, fetchWorker)
    );
    const failed = outcomes.find((o) => o.status === "rejected");
    if (failed) throw failed.reason;

    const files = candidates.map((f, idx) => {
      const content = redactSecrets(contents[idx]);
      return {
        repositoryId: repoDoc._id,
        ingestionVersion: claimedVersion,
        path: f.path,
        type: f.type,
        size: Buffer.byteLength(content),
        content,
      };
    });

    if (skipped > 0) console.warn(`Skipped ${skipped} file(s) over ${MAX_FILE_BYTES} bytes in ${meta.fullName}`);
    console.log(
      `[ingest] ${meta.fullName}: ${files.length} blobs in ${Date.now() - tBlobs}ms (concurrency ${concurrency}), total ${Date.now() - tIngest}ms`
    );

    // Save new files under a new ingestion version. Do NOT delete old active files yet.
    await RepositoryFile.deleteMany({ repositoryId: repoDoc._id, ingestionVersion: claimedVersion });
    await insertFilesBatch(repoDoc._id, files);

    const totalSizeBytes = files.reduce((sum, f) => sum + f.size, 0);
    // Only switch the active version if this run still owns the claim.
    const activated = await Repository.findOneAndUpdate(
      { _id: repoDoc._id, ingestionRunId: claimedRunId, status: "ingesting" },
      {
        $set: {
          fileCount: files.length,
          totalSizeBytes,
          status: "complete",
          ingestedAt: new Date(),
          activeIngestionVersion: claimedVersion,
          errorMessage: null,
        },
      },
      { returnDocument: "after" }
    );

    if (!activated) {
      // A newer/stale-reclaimed run took over; do not overwrite it. Clean up our staged files.
      await RepositoryFile.deleteMany({ repositoryId: repoDoc._id, ingestionVersion: claimedVersion });
      return res.status(409).json({ error: "Ingestion was superseded by a newer run. Please retry." });
    }

    repoDoc = activated;

    // Delete old versions only after the successful switch. $ne also matches
    // legacy docs with no ingestionVersion field, so nothing stale remains.
    await RepositoryFile.deleteMany({
      repositoryId: repoDoc._id,
      ingestionVersion: { $ne: claimedVersion },
    });

    res.status(201).json({ repository: serializeRepo(repoDoc) });
  } catch (err) {
    // Fetch/write failure after claiming: release the claim (restoring a
    // previously-complete repo) and drop any staged files for this version.
    console.error("[ingest] request failed:", err);
    await releaseClaim(err.message);
    if (isGitHubAuthFailure(err)) return next(err);
    if (err.status === 404) {
      return res.status(404).json({
        error: `Repository '${checked.owner}/${checked.repo}' was not found or is not accessible to your GitHub account.`,
      });
    }
    if (err.status >= 400 && err.status < 500) {
      return res.status(err.status).json({ error: "Repository could not be ingested. Check access and try again." });
    }
    next(err);
  }
});

// Preview a repository's public metadata without ingesting anything. Used by the
// "Analyze any public repository" flow. Registered before GET /:id so "lookup"
// is not matched as a repository id. Note: GitHub returns 404 for both nonexistent
// repos and private repos this user cannot see — one honest message covers both.
router.get("/lookup", async (req, res, next) => {
  const checked = validateOwnerRepo(req.query.owner, req.query.repo);
  if (checked.error) {
    return res.status(400).json({ error: checked.error });
  }

  if (!checkLookupRateLimit(req.user._id)) {
    return res.status(429).json({
      error: "Rate limit: max 30 repository lookups per minute. Please wait.",
    });
  }

  try {
    const token = decryptToken(req.user.accessToken);
    const meta = await github.getRepo(token, checked.owner, checked.repo);
    res.json({
      repo: {
        owner: meta.owner,
        name: meta.name,
        fullName: meta.fullName,
        description: meta.description,
        language: meta.language,
        defaultBranch: meta.defaultBranch,
        isPrivate: meta.isPrivate,
        starCount: meta.starCount,
        avatarUrl: meta.avatarUrl,
      },
    });
  } catch (err) {
    console.error("[lookup] request failed:", err);
    if (isGitHubAuthFailure(err)) return next(err);
    if (err.status === 404) {
      return res.status(404).json({
        error: `Repository '${checked.owner}/${checked.repo}' was not found or is not accessible to your GitHub account.`,
      });
    }
    if (err.status >= 400 && err.status < 500) {
      return res.status(err.status).json({ error: "Repository lookup failed. Check access and try again." });
    }
    next(err);
  }
});

// Repositories already ingested by this user (lightweight list).
router.get("/mine", async (req, res, next) => {
  try {
    const repos = await Repository.find({ ownerUserId: req.user._id })
      .sort({ ingestedAt: -1 })
      .select({ __v: 0 })
      .lean();

    const repoIds = repos.map((r) => r._id);
    const healthRows = await Issue.aggregate([
      { $match: { repositoryId: { $in: repoIds } } },
      {
        $group: {
          _id: "$repositoryId",
          high: { $sum: { $cond: [{ $eq: ["$severity", "high"] }, 1, 0] } },
          medium: { $sum: { $cond: [{ $eq: ["$severity", "medium"] }, 1, 0] } },
          low: { $sum: { $cond: [{ $eq: ["$severity", "low"] }, 1, 0] } },
          total: { $sum: 1 },
        },
      },
    ]);
    const healthMap = new Map(healthRows.map((h) => [String(h._id), h]));

    res.json({
      repos: repos.map((r) => {
        const repo = serializeRepo(r);
        repo.health = healthMap.get(String(r._id)) || { high: 0, medium: 0, low: 0, total: 0 };
        return repo;
      }),
    });
  } catch (err) {
    next(err);
  }
});

// Run deterministic code parsing + complexity + lint on an ingested repo.
router.post("/:id/analyze", async (req, res, next) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(404).json({ error: "Repository not found" });
    }
    const repoDoc = await Repository.findOne({ _id: req.params.id, ownerUserId: req.user._id });
    if (!repoDoc) {
      return res.status(404).json({ error: "Repository not found" });
    }
    const files = await repoFileInfos(repoDoc._id);
    if (files.length === 0) {
      return res.status(400).json({
        error: "Repository has no ingested files — run ingestion before analysis.",
      });
    }

    repoDoc.analysisStatus = "analyzing";
    repoDoc.analysisError = null;
    await repoDoc.save();

    // Analysis runs in the background: parsing+linting a whole repo inside one
    // HTTP request exceeds proxy timeouts (502s) on larger repositories.
    // Clients poll GET /:id/analysis and watch analysisStatus. If the process
    // restarts mid-job the status stays "analyzing" and re-running overwrites it.
    const token = decryptToken(req.user.accessToken);
    analyzeRepository(repoDoc, token)
      .then(async () => {
        repoDoc.analysisStatus = "complete";
        repoDoc.analysisCompletedAt = new Date();
        repoDoc.analysisError = null;
        await repoDoc.save();
      })
      .catch(async (err) => {
        console.error("Background analysis failed:", err);
        try {
          repoDoc.analysisStatus = "failed";
          repoDoc.analysisError = err.message;
          await repoDoc.save();
        } catch {
          /* ignore secondary failure */
        }
      });

    return res.status(202).json({
      status: "analyzing",
      repository: serializeRepo(repoDoc),
    });
  } catch (err) {
    next(err);
  }
});

// Analysis summary + per-file results (light: no full lint detail).
router.get("/:id/analysis", async (req, res, next) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(404).json({ error: "Repository not found" });
    }
    const repoDoc = await Repository.findOne({ _id: req.params.id, ownerUserId: req.user._id }).lean();
    if (!repoDoc) {
      return res.status(404).json({ error: "Repository not found" });
    }
    const [analysisDocs, totalFiles] = await Promise.all([
      FileAnalysis.find({ repositoryId: repoDoc._id }).sort({ path: 1 }).lean(),
      repoFileInfos(repoDoc._id).then((f) => f.length),
    ]);
    const summary = buildAnalysisSummary(analysisDocs, totalFiles);
    summary.message = analysisMessage(summary);
    res.json({
      repository: {
        id: String(repoDoc._id),
        analysisStatus: repoDoc.analysisStatus,
        analysisCompletedAt: repoDoc.analysisCompletedAt,
        analysisError: repoDoc.analysisError ? "Code analysis failed. Please retry." : null,
      },
      summary,
      files: analysisDocs.map(serializeAnalysisFile),
    });
  } catch (err) {
    next(err);
  }
});

// Dependency graph derived from FileAnalysis imports (internal + external).
router.get("/:id/graph", async (req, res, next) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(404).json({ error: "Repository not found" });
    }
    const repoDoc = await Repository.findOne({ _id: req.params.id, ownerUserId: req.user._id }).lean();
    if (!repoDoc) {
      return res.status(404).json({ error: "Repository not found" });
    }
    const hasAnalysis = await FileAnalysis.exists({ repositoryId: repoDoc._id });
    if (!hasAnalysis) {
      return res.status(400).json({
        error: "No analysis found — run code analysis before viewing the dependency graph.",
      });
    }
    const graph = await buildDependencyGraph(repoDoc._id);
    res.json(graph);
  } catch (err) {
    next(err);
  }
});

function embedStaleBefore() {
  const ms = parseInt(process.env.EMBED_STALE_MS || String(10 * 60 * 1000), 10);
  return new Date(Date.now() - (Number.isFinite(ms) ? ms : 10 * 60 * 1000));
}

// Background embedding job. Publishes results only while it still owns the
// embeddingRunId claim, so a superseded/stale worker cannot overwrite a newer run.
async function runEmbeddingJob({ repoId, runId, activeVersion }) {
  const t0 = Date.now();
  try {
    const current = await Repository.findOne({ _id: repoId, embeddingRunId: runId });
    if (!current) return;

    const repoFiles = await RepositoryFile.find({
      repositoryId: repoId,
      ...activeVersionFilter(activeVersion),
    }).lean();
    const eligibleFiles = repoFiles.filter((f) => isEligibleFile(f.path));

    const analysisMap = new Map();
    const analyses = await FileAnalysis.find({ repositoryId: repoId }).lean();
    for (const a of analyses) analysisMap.set(a.path, a);

    const allChunks = [];
    for (const file of eligibleFiles) {
      const analysis = analysisMap.get(file.path) || null;
      const parts = chunkFile(file.content, file.path, analysis);
      for (let i = 0; i < parts.length; i++) {
        const content = parts[i];
        allChunks.push({
          repositoryId: repoId,
          path: file.path,
          chunkIndex: i,
          content,
          tokenCount: estimateTokens(content),
          contentHash: hashContent(content),
        });
      }
    }

    if (allChunks.length === 0) throw new Error("Chunking produced no chunks");

    // Reuse stored embeddings for unchanged chunks (content-hash skip) so iterative
    // re-embeds do not burn daily Gemini quota; only changed/new chunks are embedded.
    const { chunks: finalChunks, skipped, embedded } = await embedChunks(allChunks, "RETRIEVAL_DOCUMENT");

    await Chunk.deleteMany({ repositoryId: repoId });
    await insertDocsBatch(Chunk, finalChunks);

    // Raw source is now redundant with chunk content, so drop it from
    // RepositoryFile for every path we actually chunked. Non-chunked files
    // (JSON, configs, unsupported languages) keep their stored source.
    const chunkedPaths = await Chunk.distinct("path", { repositoryId: repoId });
    const purgeResult = await RepositoryFile.deleteMany({
      repositoryId: repoId,
      path: { $in: chunkedPaths },
      ...activeVersionFilter(activeVersion),
    });

    const result = {
      chunksCreated: finalChunks.length,
      chunksSkipped: skipped,
      chunksEmbedded: embedded,
      eligibleFiles: eligibleFiles.length,
      filesPurged: purgeResult.deletedCount,
      durationMs: Date.now() - t0,
    };
    const finished = await Repository.findOneAndUpdate(
      { _id: repoId, embeddingRunId: runId, embeddingStatus: "embedding" },
      {
        $set: {
          embeddingStatus: "complete",
          embeddingCompletedAt: new Date(),
          embeddingCount: finalChunks.length,
          embeddingError: null,
          embeddingResult: result,
          embeddingRunId: null,
        },
      },
      { returnDocument: "after" }
    );
    if (!finished) {
      console.warn(`[embed] run ${runId} was superseded; results not published`);
      return;
    }
    console.log(
      `[embed] ${finished.fullName}: ${result.chunksCreated} chunks (${result.chunksEmbedded} embedded, ${result.chunksSkipped} reused) in ${result.durationMs}ms`
    );
  } catch (err) {
    console.error("[embed] background job failed:", err.message);
    try {
      await Repository.findOneAndUpdate(
        { _id: repoId, embeddingRunId: runId, embeddingStatus: "embedding" },
        { $set: { embeddingStatus: "failed", embeddingError: err.message, embeddingRunId: null } }
      );
    } catch {
      /* best-effort status update */
    }
  }
}

// Chunk + embed eligible files for RAG (JS/TS + markdown). Returns 202 and runs
// in the background; poll GET /:id/embed-status for progress/results. An atomic
// embeddingRunId claim prevents duplicate concurrent runs, with stale-claim
// expiry and startup recovery for jobs orphaned by a server restart.
router.post("/:id/embed", async (req, res, next) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(404).json({ error: "Repository not found" });
    }
    const repoDoc = await Repository.findOne({ _id: req.params.id, ownerUserId: req.user._id });
    if (!repoDoc) return res.status(404).json({ error: "Repository not found" });

    const staleBefore = embedStaleBefore();
    const running =
      repoDoc.embeddingStatus === "embedding" &&
      repoDoc.embeddingStartedAt &&
      repoDoc.embeddingStartedAt >= staleBefore;
    if (running) {
      return res.status(409).json({ error: "Embedding is already in progress. Please wait for it to finish." });
    }

    const activeVersion = repoDoc.activeIngestionVersion ?? 0;
    const repoFiles = await RepositoryFile.find({
      repositoryId: repoDoc._id,
      ...activeVersionFilter(activeVersion),
    })
      .select({ path: 1, content: 1 })
      .lean();
    const eligibleFiles = repoFiles.filter((f) => isEligibleFile(f.path));
    const existingChunks = await Chunk.countDocuments({ repositoryId: repoDoc._id });
    if (eligibleFiles.length === 0) {
      if (existingChunks > 0) {
        // Raw source for chunked files is purged after a successful embed.
        // Re-running Prepare has nothing new to chunk, so keep the existing
        // embeddings rather than failing the whole one-click flow.
        const completed = await Repository.findOneAndUpdate(
          { _id: repoDoc._id, ownerUserId: req.user._id },
          {
            $set: {
              embeddingStatus: "complete",
              embeddingCompletedAt: new Date(),
              embeddingCount: existingChunks,
              embeddingError: null,
              embeddingRunId: null,
            },
          },
          { returnDocument: "after" }
        );
        return res.status(200).json({
          status: "complete",
          embeddingCount: existingChunks,
          repository: serializeRepo(completed),
        });
      }
      return res.status(400).json({ error: "No eligible files to embed (JS/TS or markdown required)." });
    }

    const force = req.query.force === "true";
    if (existingChunks > 0 && !force) {
      const stale =
        repoDoc.embeddingCompletedAt &&
        repoDoc.analysisCompletedAt &&
        repoDoc.embeddingCompletedAt >= repoDoc.analysisCompletedAt;
      const upToDate = repoDoc.embeddingStatus === "complete" && (stale || !repoDoc.analysisCompletedAt);
      if (upToDate) {
        return res.status(409).json({
          error: "Embeddings already exist and repository has not been re-analyzed since. Use ?force=true to re-embed.",
          embeddingCount: existingChunks,
          embeddingCompletedAt: repoDoc.embeddingCompletedAt,
        });
      }
    }

    if (!process.env.GEMINI_API_KEY) {
      return res.status(503).json({ error: "The AI service is temporarily unavailable. Please try again later." });
    }

    const runId = new mongoose.Types.ObjectId().toString();
    const claimed = await Repository.findOneAndUpdate(
      {
        _id: repoDoc._id,
        ownerUserId: req.user._id,
        $or: [
          { embeddingStatus: { $ne: "embedding" } },
          { embeddingStatus: "embedding", embeddingStartedAt: { $lt: staleBefore } },
          { embeddingStatus: "embedding", embeddingStartedAt: { $exists: false } },
        ],
      },
      {
        $set: {
          embeddingStatus: "embedding",
          embeddingStartedAt: new Date(),
          embeddingRunId: runId,
          embeddingError: null,
        },
      },
      { returnDocument: "after" }
    );

    if (!claimed) {
      return res.status(409).json({ error: "Embedding is already in progress. Please wait for it to finish." });
    }

    runEmbeddingJob({
      repoId: claimed._id,
      runId,
      activeVersion: claimed.activeIngestionVersion ?? 0,
    }).catch((err) => console.error("Background embedding claim error:", err));

    return res.status(202).json({ status: "embedding", repository: serializeRepo(claimed) });
  } catch (err) {
    next(err);
  }
});

// Embedding status (lightweight check for frontend).
router.get("/:id/embed-status", async (req, res, next) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ error: "Repository not found" });
    const repoDoc = await Repository.findOne({ _id: req.params.id, ownerUserId: req.user._id }).lean();
    if (!repoDoc) return res.status(404).json({ error: "Repository not found" });
    const chunkCount = await Chunk.countDocuments({ repositoryId: repoDoc._id });
    res.json({
      embeddingStatus: repoDoc.embeddingStatus || "none",
      embeddingCount: chunkCount,
      embeddingStartedAt: repoDoc.embeddingStartedAt || null,
      embeddingCompletedAt: repoDoc.embeddingCompletedAt || null,
      embeddingError: repoDoc.embeddingError ? "Embedding failed. Please retry." : null,
      embeddingResult: repoDoc.embeddingResult || null,
      dimension: EMBEDDING_DIMENSION,
      model: GEMINI_EMBED_MODEL,
    });
  } catch (err) {
    next(err);
  }
});

// Chat history for this repo (owner-only, most recent first, paginated).
router.get("/:id/chat-history", async (req, res, next) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ error: "Repository not found" });
    const repoDoc = await Repository.findOne({ _id: req.params.id, ownerUserId: req.user._id }).lean();
    if (!repoDoc) return res.status(404).json({ error: "Repository not found" });
    const page = Math.max(parseInt(req.query.page || "1", 10), 1);
    const limit = Math.min(Math.max(parseInt(req.query.limit || "20", 10), 1), 50);
    const skip = (page - 1) * limit;
    const [messages, total] = await Promise.all([
      ChatMessage.find({ repositoryId: repoDoc._id, userId: req.user._id })
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      ChatMessage.countDocuments({ repositoryId: repoDoc._id, userId: req.user._id }),
    ]);
    res.json({
      messages: messages.map((m) => ({
        id: String(m._id),
        role: m.role,
        content: m.content,
        sourceFiles: m.sourceFiles || [],
        createdAt: m.createdAt,
      })),
      total,
      page,
      limit,
    });
  } catch (err) {
    next(err);
  }
});

// RAG Q&A — retrieve relevant chunks, call Gemini, store chat history. Rate limited.
router.post("/:id/ask", async (req, res, next) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ error: "Repository not found" });
    const repoDoc = await Repository.findOne({ _id: req.params.id, ownerUserId: req.user._id });
    if (!repoDoc) return res.status(404).json({ error: "Repository not found" });

    const { question } = req.body || {};
    if (!question || typeof question !== "string" || question.trim().length < 3) {
      return res.status(400).json({ error: "question is required (min 3 chars)" });
    }
    if (question.length > 2000) return res.status(400).json({ error: "question too long (max 2000 chars)" });

    if (!checkAskRateLimit(req.user._id)) {
      return res.status(429).json({ error: "Rate limit: max 10 questions per minute. Please wait." });
    }

    const chunkCount = await Chunk.countDocuments({ repositoryId: repoDoc._id });
    if (chunkCount === 0) {
      return res.status(400).json({ error: "No embeddings found — generate embeddings first via POST /:id/embed." });
    }

    if (!process.env.GEMINI_API_KEY) {
      return res.status(503).json({ error: "The AI service is temporarily unavailable. Please try again later." });
    }

    const tTotal = Date.now();
    let relevantChunks = [];
    let embedMs = 0;
    let vectorMs = 0;
    try {
      const retrieved = await retrieveRelevantChunks(repoDoc._id, question.trim());
      relevantChunks = retrieved.chunks;
      embedMs = retrieved.embedMs;
      vectorMs = retrieved.vectorMs;
    } catch (err) {
      if (err instanceof DailyQuotaError) {
        console.error("[ask] embedding quota failure:", err.detail || err);
        return res.status(429).json({ error: err.message });
      }
      console.error("[ask] retrieval failed:", err);
      return res.status(500).json({ error: "Unable to retrieve code context right now. Please try again later." });
    }

    if (relevantChunks.length === 0) {
      return res.status(500).json({ error: "Unable to retrieve code context right now. Please try again later." });
    }

    const sourceFiles = [...new Set(relevantChunks.map((c) => c.path))];
    let answer;
    let genMs = 0;
    const tGen = Date.now();
    try {
      const result = await generateAnswer(question.trim(), relevantChunks);
      answer = result.answer;
      genMs = Date.now() - tGen;
    } catch (err) {
      genMs = Date.now() - tGen;
      const totalMs = Date.now() - tTotal;
      console.log(`[ask] embed: ${embedMs}ms, vectorSearch: ${vectorMs}ms, generateContent: ${genMs}ms (failed), total: ${totalMs}ms`);
      // Surface 503 as 503 so the UI can show "high demand, try again" instead of generic 500
      if (/503|UNAVAILABLE|high demand/.test(err.message)) {
        return res.status(503).json({ error: "The AI service is temporarily unavailable. Please try again later." });
      }
      throw err;
    }
    const totalMs = Date.now() - tTotal;
    console.log(`[ask] embed: ${embedMs}ms, vectorSearch: ${vectorMs}ms, generateContent: ${genMs}ms, total: ${totalMs}ms`);

    const userMsg = await ChatMessage.create({
      repositoryId: repoDoc._id,
      userId: req.user._id,
      role: "user",
      content: question.trim(),
    });
    const assistantMsg = await ChatMessage.create({
      repositoryId: repoDoc._id,
      userId: req.user._id,
      role: "assistant",
      content: answer,
      sourceFiles,
    });

    res.json({
      answer,
      sourceFiles,
      chunksUsed: relevantChunks.length,
      messages: [
        { id: String(userMsg._id), role: "user", content: userMsg.content, createdAt: userMsg.createdAt },
        { id: String(assistantMsg._id), role: "assistant", content: answer, sourceFiles, createdAt: assistantMsg.createdAt },
      ],
    });
  } catch (err) {
    next(err);
  }
});

// Run deterministic issue detection (no AI) and persist issues for this repo.
// Delete-then-insert is used so stale issues never linger after re-detection.
router.post("/:id/detect-issues", async (req, res, next) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ error: "Repository not found" });
    const repoDoc = await Repository.findOne({ _id: req.params.id, ownerUserId: req.user._id });
    if (!repoDoc) return res.status(404).json({ error: "Repository not found" });

    const hasAnalysis = await FileAnalysis.exists({ repositoryId: repoDoc._id });
    if (!hasAnalysis) {
      return res.status(400).json({ error: "No analysis found — run code analysis before detecting issues." });
    }

    const { issues } = await detectIssues(repoDoc._id);

    await Issue.deleteMany({ repositoryId: repoDoc._id });
    if (issues.length > 0) {
      const docs = issues.map((i) => ({
        repositoryId: repoDoc._id,
        type: i.type,
        severity: i.severity,
        filePath: i.filePath,
        relatedFilePath: i.relatedFilePath,
        message: i.message,
        detail: i.detail,
        aiExplanation: null,
        aiSuggestion: null,
      }));
      await insertDocsBatch(Issue, docs);
    }

    const summary = await summarizeIssues(repoDoc._id);
    res.status(201).json({
      repositoryId: String(repoDoc._id),
      message: summary.total === 0 ? "No issues detected." : "Issue detection complete.",
      ...summary,
    });
  } catch (err) {
    next(err);
  }
});

// List issues with optional type/severity filters, paginated, high severity first.
router.get("/:id/issues", async (req, res, next) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ error: "Repository not found" });
    const repoDoc = await Repository.findOne({ _id: req.params.id, ownerUserId: req.user._id }).lean();
    if (!repoDoc) return res.status(404).json({ error: "Repository not found" });

    const page = Math.max(parseInt(req.query.page || "1", 10), 1);
    const limit = Math.min(Math.max(parseInt(req.query.limit || "50", 10), 1), 100);
    const skip = (page - 1) * limit;

    const match = { repositoryId: repoDoc._id };
    if (req.query.type) match.type = req.query.type;
    if (req.query.severity) {
      // Accept a single severity ("high") or a comma list ("high,medium")
      // so the UI can default to "important only" without hiding the counts.
      const severities = String(req.query.severity)
        .split(",")
        .map((s) => s.trim())
        .filter((s) => ["high", "medium", "low"].includes(s));
      if (severities.length === 1) match.severity = severities[0];
      else if (severities.length > 1) match.severity = { $in: severities };
    }

    const pagePipeline = [
      { $match: match },
      {
        $addFields: {
          severityRank: {
            $switch: {
              branches: [
                { case: { $eq: ["$severity", "high"] }, then: 0 },
                { case: { $eq: ["$severity", "medium"] }, then: 1 },
              ],
              default: 2,
            },
          },
        },
      },
      { $sort: { severityRank: 1, createdAt: -1 } },
      {
        $facet: {
          data: [{ $skip: skip }, { $limit: limit }],
          total: [{ $count: "total" }],
        },
      },
    ];

    const [facetResults, summary] = await Promise.all([
      Issue.aggregate(pagePipeline),
      summarizeIssues(match.repositoryId),
    ]);
    const { data = [], total = [] } = facetResults[0] || {};
    const totalCount = total[0]?.total || 0;

    res.json({
      issues: data.map(serializeIssue),
      total: totalCount,
      page,
      limit,
      filters: { type: req.query.type || null, severity: req.query.severity || null },
      summary,
    });
  } catch (err) {
    next(err);
  }
});

// On-demand AI explanation for a single issue. Cached on the Issue doc and rate
// limited (same pattern as /ask) to protect free-tier Gemini quota.
router.post("/:id/issues/:issueId/explain", async (req, res, next) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id) || !mongoose.isValidObjectId(req.params.issueId)) {
      return res.status(404).json({ error: "Issue not found" });
    }
    const repoDoc = await Repository.findOne({ _id: req.params.id, ownerUserId: req.user._id });
    if (!repoDoc) return res.status(404).json({ error: "Repository not found" });

    const issue = await Issue.findOne({ _id: req.params.issueId, repositoryId: repoDoc._id });
    if (!issue) return res.status(404).json({ error: "Issue not found" });

    // Cache hit — return stored explanation without calling Gemini again.
    if (issue.aiExplanation) {
      return res.json({
        issue: serializeIssue(issue.toObject()),
        aiExplanation: issue.aiExplanation,
        aiSuggestion: issue.aiSuggestion,
        cached: true,
      });
    }

    if (!checkExplainRateLimit(req.user._id)) {
      return res.status(429).json({ error: "Rate limit: max 10 explanations per minute. Please wait." });
    }
    if (!process.env.GEMINI_API_KEY) {
      return res.status(503).json({ error: "The AI service is temporarily unavailable. Please try again later." });
    }

    const primary = await issueExcerpt(repoDoc._id, issue.filePath, anchorLineFor(issue.toObject()));
    let related = null;
    if (issue.relatedFilePath) {
      related = await issueExcerpt(repoDoc._id, issue.relatedFilePath, issue.detail?.lineB || 0);
    }
    if (!primary) {
      // File content unreachable (deleted/not ingested) — nothing to ground an explanation in.
      const fallback = { explanation: "No file content available for this issue — cannot explain without code context.", suggestion: "" };
      issue.aiExplanation = fallback.explanation;
      issue.aiSuggestion = fallback.suggestion;
      await issue.save();
      return res.json({
        issue: serializeIssue(issue.toObject()),
        aiExplanation: fallback.explanation,
        aiSuggestion: fallback.suggestion,
      });
    }

    let result;
    try {
      result = await explainIssue({
        filePath: primary.path,
        excerpt: primary.excerpt,
        relatedFilePath: related?.path || null,
        relatedExcerpt: related?.excerpt || null,
        issueType: issue.type,
        message: issue.message,
      });
    } catch (err) {
      console.error("[issue-explain] generation failed:", err);
      if (/503|UNAVAILABLE|high demand/.test(err.message)) {
        return res.status(503).json({ error: "The AI service is temporarily unavailable. Please try again later." });
      }
      throw err;
    }

    const { explanation, suggestion } = splitExplanation(result.answer);
    issue.aiExplanation = explanation;
    issue.aiSuggestion = suggestion;
    await issue.save();

    res.json({
      issue: serializeIssue(issue.toObject()),
      aiExplanation: explanation,
      aiSuggestion: suggestion,
      cached: false,
    });
  } catch (err) {
    next(err);
  }
});

// ---------- Documentation generation routes (Phase 7) ----------

function serializeDoc(doc) {
  return {
    sectionType: doc.sectionType,
    content: doc.content,
    sourceFiles: doc.sourceFiles || [],
    generatedAt: doc.generatedAt,
  };
}

// List cached documentation sections for this repo (GET — returns null for ungenerated).
router.get("/:id/docs", async (req, res, next) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ error: "Repository not found" });
    const repoDoc = await Repository.findOne({ _id: req.params.id, ownerUserId: req.user._id }).lean();
    if (!repoDoc) return res.status(404).json({ error: "Repository not found" });

    const docs = await Documentation.find({ repositoryId: repoDoc._id }).lean();
    const byType = new Map(docs.map((d) => [d.sectionType, d]));
    const sections = SECTION_TYPES.map((st) => {
      const doc = byType.get(st);
      return doc ? serializeDoc(doc) : { sectionType: st, content: null, sourceFiles: [], generatedAt: null };
    });
    res.json({ repositoryId: String(repoDoc._id), sections });
  } catch (err) {
    next(err);
  }
});

// Generate documentation sections sequentially — skip sections already generated
// after the last analysis run; process sequentially to avoid parallel Gemini calls.
router.post("/:id/docs/generate", async (req, res, next) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ error: "Repository not found" });
    const repoDoc = await Repository.findOne({ _id: req.params.id, ownerUserId: req.user._id });
    if (!repoDoc) return res.status(404).json({ error: "Repository not found" });

    const hasAnalysis = await FileAnalysis.exists({ repositoryId: repoDoc._id });
    if (!hasAnalysis) {
      return res.status(400).json({ error: "No analysis found — run code analysis before generating documentation." });
    }

    // Determine which sections to generate (default: all).
    let requested = SECTION_TYPES;
    if (req.body && Array.isArray(req.body.sections) && req.body.sections.length > 0) {
      requested = req.body.sections.filter((s) => SECTION_TYPES.includes(s));
      if (requested.length === 0) {
        return res.status(400).json({ error: "Invalid section type(s). Valid types: " + SECTION_TYPES.join(", ") });
      }
    }

    if (!checkDocsRateLimit(req.user._id)) {
      return res.status(429).json({ error: "Rate limit: max 5 documentation requests per minute. Please wait." });
    }

    // Pre-check API key only if at least one section needs regeneration.
    const existingDocs = await Documentation.find({ repositoryId: repoDoc._id, sectionType: { $in: requested } }).lean();
    const existingByType = new Map(existingDocs.map((d) => [d.sectionType, d]));
    const needsGeneration = requested.filter((st) => !docIsFresh(existingByType.get(st), repoDoc));

    if (needsGeneration.length > 0 && !process.env.GEMINI_API_KEY) {
      return res.status(503).json({ error: "The AI service is temporarily unavailable. Please try again later." });
    }

    const sections = [];
    const generated = [];
    const cached = [];
    const errors = [];

    for (const st of requested) {
      const existing = existingByType.get(st);
      if (docIsFresh(existing, repoDoc)) {
        cached.push(st);
        sections.push(serializeDoc(existing));
        continue;
      }
      try {
        const { content, sourceFiles } = await generateSection(repoDoc._id, st, repoDoc);
        const doc = await Documentation.findOneAndUpdate(
          { repositoryId: repoDoc._id, sectionType: st },
          { $set: { content, sourceFiles, generatedAt: new Date() } },
          { upsert: true, new: true }
        );
        generated.push(st);
        sections.push(serializeDoc(doc));
      } catch (err) {
        console.error(`[docs] section ${st} generation failed:`, err);
        errors.push({ sectionType: st, error: "This documentation section could not be generated. Please try again later." });
        const fallback = existing
          ? serializeDoc(existing)
          : { sectionType: st, content: null, sourceFiles: [], generatedAt: null };
        sections.push(fallback);
      }
    }

    res.json({
      repositoryId: String(repoDoc._id),
      sections,
      generated,
      cached,
      errors,
      message: `Generated ${generated.length} section(s), ${cached.length} cached, ${errors.length} failed.`,
    });
  } catch (err) {
    next(err);
  }
});

// Force-regenerate a single documentation section (bypass cache). Rate-limited.
router.post("/:id/docs/:sectionType/regenerate", async (req, res, next) => {
  try {
    const { sectionType } = req.params;
    if (!SECTION_TYPES.includes(sectionType)) {
      return res.status(400).json({ error: `Invalid section type: ${sectionType}. Valid types: ${SECTION_TYPES.join(", ")}` });
    }
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(404).json({ error: "Repository not found" });
    const repoDoc = await Repository.findOne({ _id: req.params.id, ownerUserId: req.user._id });
    if (!repoDoc) return res.status(404).json({ error: "Repository not found" });

    const hasAnalysis = await FileAnalysis.exists({ repositoryId: repoDoc._id });
    if (!hasAnalysis) {
      return res.status(400).json({ error: "No analysis found — run code analysis before generating documentation." });
    }

    if (!checkDocsRateLimit(req.user._id)) {
      return res.status(429).json({ error: "Rate limit: max 5 documentation requests per minute. Please wait." });
    }
    if (!process.env.GEMINI_API_KEY) {
      return res.status(503).json({ error: "The AI service is temporarily unavailable. Please try again later." });
    }

    const { content, sourceFiles } = await generateSection(repoDoc._id, sectionType, repoDoc);
    const doc = await Documentation.findOneAndUpdate(
      { repositoryId: repoDoc._id, sectionType },
      { $set: { content, sourceFiles, generatedAt: new Date() } },
      { upsert: true, new: true }
    );

    res.json({
      repositoryId: String(repoDoc._id),
      section: serializeDoc(doc),
      message: `${sectionType} section regenerated.`,
    });
  } catch (err) {
    console.error("[docs] section regeneration failed:", err);
    if (/503|UNAVAILABLE|high demand/i.test(err.message)) {
      return res.status(503).json({ error: "The AI service is temporarily unavailable. Please try again later." });
    }
    next(err);
  }
});

// Single ingested repository: metadata + file list (paths/sizes only).
// Aggregated health/dashboard data for a repository. Query-only: shapes data
// already computed by earlier phases into a single payload (no recomputation).
router.get("/:id/dashboard", async (req, res, next) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(404).json({ error: "Repository not found" });
    }
    const repo = await Repository.findOne({ _id: req.params.id, ownerUserId: req.user._id })
      .select({ __v: 0 })
      .lean();
    if (!repo) {
      return res.status(404).json({ error: "Repository not found" });
    }

    const repoId = repo._id;

    const [fileStats, issueStats, languageDocs, docs, graph] = await Promise.all([
      FileAnalysis.aggregate([
        { $match: { repositoryId: repoId } },
        {
          $group: {
            _id: null,
            files: { $sum: 1 },
            avgComplexity: { $avg: "$complexityScore" },
            totalLines: { $sum: "$linesOfCode" },
            totalFunctions: { $sum: { $size: "$functions" } },
            totalLintIssues: { $sum: { $size: "$lintIssues" } },
          },
        },
      ]),
      Issue.aggregate([
        { $match: { repositoryId: repoId } },
        {
          $group: {
            _id: null,
            high: { $sum: { $cond: [{ $eq: ["$severity", "high"] }, 1, 0] } },
            medium: { $sum: { $cond: [{ $eq: ["$severity", "medium"] }, 1, 0] } },
            low: { $sum: { $cond: [{ $eq: ["$severity", "low"] }, 1, 0] } },
            total: { $sum: 1 },
            lastDetected: { $max: "$createdAt" },
          },
        },
      ]),
      FileAnalysis.aggregate([
        { $match: { repositoryId: repoId } },
        { $group: { _id: "$language", count: { $sum: 1 } } },
        { $sort: { count: -1 } },
      ]),
      Documentation.find({ repositoryId: repoId }).select({ sectionType: 1, generatedAt: 1 }).lean(),
      buildDependencyGraph(repoId),
    ]);

    const stats = fileStats[0] || { files: 0, avgComplexity: 0, totalLines: 0, totalFunctions: 0, totalLintIssues: 0 };
    const issues = issueStats[0] || { high: 0, medium: 0, low: 0, total: 0, lastDetected: null };
    const sections = docs
      .map((d) => ({ sectionType: d.sectionType, generatedAt: d.generatedAt }))
      .sort((a, b) => new Date(a.generatedAt) - new Date(b.generatedAt));

    const topFiles = graph.nodes
      .filter((n) => n.type === "internal")
      .sort((a, b) => b.inDegree - a.inDegree)
      .slice(0, 5)
      .map((n) => ({ path: n.path, label: n.label, inDegree: n.inDegree }));

    res.json({
      repository: {
        id: String(repo._id),
        fullName: repo.fullName,
        language: repo.language,
        status: repo.status,
        fileCount: repo.fileCount,
        totalSizeBytes: repo.totalSizeBytes,
        analysisStatus: repo.analysisStatus || "none",
        analysisCompletedAt: repo.analysisCompletedAt || null,
        embeddingStatus: repo.embeddingStatus || "none",
        embeddingCompletedAt: repo.embeddingCompletedAt || null,
        embeddingCount: repo.embeddingCount || 0,
        docsGeneratedAt: sections.length ? sections[sections.length - 1].generatedAt : null,
      },
      files: {
        analyzed: stats.files,
        averageComplexity: Math.round((stats.avgComplexity || 0) * 100) / 100,
        totalLinesOfCode: stats.totalLines,
        totalFunctions: stats.totalFunctions,
        totalLintIssues: stats.totalLintIssues,
        languages: languageDocs.map((l) => ({ language: l._id || "other", count: l.count })),
      },
      issues: {
        total: issues.total,
        bySeverity: { high: issues.high, medium: issues.medium, low: issues.low },
        lastDetectedAt: issues.lastDetected || null,
      },
      dependencies: {
        topFiles,
        internalEdges: graph.stats.internalEdges,
        externalPackages: graph.stats.externalPackages,
      },
      documentation: {
        sections,
        generated: sections.length,
        total: SECTION_TYPES.length,
      },
    });
  } catch (err) {
    next(err);
  }
});

router.get("/:id", async (req, res, next) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(404).json({ error: "Repository not found" });
    }
    const doc = await Repository.findOne({ _id: req.params.id, ownerUserId: req.user._id })
      .select({ __v: 0 })
      .lean();
    if (!doc) {
      return res.status(404).json({ error: "Repository not found" });
    }
    const info = await repoFileInfos(doc._id);
    const files = info
      .map((f) => (f.purged ? { id: null, path: f.path, type: "file", size: null, purged: true } : serializeFile(f)))
      .sort((a, b) => a.path.localeCompare(b.path));
    res.json({ repository: serializeRepo(doc), files });
  } catch (err) {
    next(err);
  }
});

// File content by path — the Files tab uses this for entries whose raw source
// was purged after embedding (id === null, they no longer exist in RepositoryFile).
// Live-re-fetches from GitHub and re-caches so repeat views don't re-fetch.
router.get("/:id/files/by-path", async (req, res, next) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(404).json({ error: "Repository not found" });
    }
    const path = String(req.query.path || "").trim();
    if (!path) {
      return res.status(400).json({ error: "path query parameter is required" });
    }
    const repoDoc = await Repository.findOne({ _id: req.params.id, ownerUserId: req.user._id })
      .select({ owner: 1, name: 1, fullName: 1, defaultBranch: 1, activeIngestionVersion: 1 })
      .lean();
    if (!repoDoc) {
      return res.status(404).json({ error: "Repository not found" });
    }
    const activeVersion = repoDoc.activeIngestionVersion ?? 0;
    const file = await RepositoryFile.findOne({
      repositoryId: repoDoc._id,
      path,
      ...activeVersionFilter(activeVersion),
    })
      .select({ __v: 0, updatedAt: 0 })
      .lean();
    if (file) {
      return res.json({
        file: {
          id: String(file._id),
          repositoryId: String(file.repositoryId),
          path: file.path,
          type: file.type,
          size: file.size,
          content: file.content,
        },
      });
    }

    // Doc missing — source was purged after embedding. Re-fetch live from GitHub.
    const token = decryptToken(req.user.accessToken);
    const fetched = await refetchFileContent(token, repoDoc, path);
    if (!fetched.ok) {
      return res.status(410).json({ error: SOURCE_REMOVED_REASON });
    }

    // Re-cache under the active version so later reads (and re-ingests) see it
    // as part of the current version. Delete-then-create also replaces any
    // legacy doc that had no ingestionVersion field.
    await RepositoryFile.deleteMany({
      repositoryId: repoDoc._id,
      path,
      ...activeVersionFilter(activeVersion),
    });
    await RepositoryFile.create({
      repositoryId: repoDoc._id,
      ingestionVersion: activeVersion,
      path,
      type: "file",
      size: fetched.size,
      content: fetched.content,
    });

    res.json({
      file: {
        id: null,
        repositoryId: String(repoDoc._id),
        path,
        type: "file",
        size: fetched.size,
        content: fetched.content,
      },
    });
  } catch (err) {
    next(err);
  }
});

// Single ingested file with its content (used by later parsing/RAG phases).
router.get("/:id/files/:fileId", async (req, res, next) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id) || !mongoose.isValidObjectId(req.params.fileId)) {
      return res.status(404).json({ error: "File not found" });
    }
    const repoDoc = await Repository.findOne({ _id: req.params.id, ownerUserId: req.user._id })
      .select({ _id: 1, activeIngestionVersion: 1 })
      .lean();
    if (!repoDoc) {
      return res.status(404).json({ error: "Repository not found" });
    }
    const activeVersion = repoDoc.activeIngestionVersion ?? 0;
    const file = await RepositoryFile.findOne({
      _id: req.params.fileId,
      repositoryId: repoDoc._id,
      ...activeVersionFilter(activeVersion),
    })
      .select({ __v: 0, updatedAt: 0 })
      .lean();
    if (!file) {
      return res.status(404).json({ error: "File not found" });
    }
    res.json({
      file: {
        id: String(file._id),
        repositoryId: String(file.repositoryId),
        path: file.path,
        type: file.type,
        size: file.size,
        content: file.content,
      },
    });
  } catch (err) {
    next(err);
  }
});

module.exports = router;