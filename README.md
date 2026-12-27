# CodeLens

**AI-powered codebase intelligence platform** — connect a GitHub repository, click **Prepare**, and explore its structure, health, issues, documentation, and an AI assistant grounded in the code.

[Live demo](https://codelensapp.vercel.app) · [Specification](SPEC.md)

![CodeLens landing page](docs/screenshots/home.png)

## What it does

- **GitHub OAuth** — sign in and ingest repositories you can access, or any public repository.
- **Versioned ingestion** — fetches repository trees and files with bounded concurrency, skips binaries, lockfiles, and credential files, and redacts secrets before anything is stored or sent to an AI model.
- **One-click Prepare** — runs three ordered steps: analyze code, detect important issues, and chunk/embed eligible files for Ask. Failures show a clear message and **Retry** resumes at the failed step.
- **Overview** — repository metadata, files analyzed, average complexity, lint counts, issues by severity, most-depended-on files, and documentation status.
- **Ask** — RAG over your repository: retrieves relevant chunks from Atlas Vector Search, wraps each in untrusted-content boundaries, and asks Gemini for a grounded answer with source file references.
- **Issues** — deterministic findings for lint, complexity, missing tests, dependency risk, and duplication. AI explanations can be requested per issue.
- **Docs** — generates up to six sections (Overview, Architecture, API, Modules, Setup, Contributing) from repository analysis and exports them as Markdown.
- **More** — Files, dependency Graph, Code analysis, and Docs views for deeper inspection.

## Screenshots

### Select a repository

![Select a repository](docs/screenshots/repositories.png)

### Repository overview and Prepare

![Repository overview with Prepare button](docs/screenshots/overview.png)

### Ask the codebase

![Ask tab with a grounded answer](docs/screenshots/ask.png)

### Important issues

![Issues tab showing high-severity lint findings](docs/screenshots/issues.png)

### Generated documentation

![Docs tab with six generated sections](docs/screenshots/docs.png)

## Architecture

```mermaid
flowchart LR
  subgraph Browser["Browser"]
    UI["React 19 SPA<br/>Vite + Tailwind CSS"]
  end

  subgraph Vercel["Vercel"]
    EDGE["Static SPA<br/>rewrites /api/* and /auth/*"]
  end

  subgraph RenderEdge["Render edge"]
    PROXY["Cloudflare + Render proxy<br/>forwarded client IP"]
  end

  subgraph Render["Express API - Render"]
    AUTH["GitHub OAuth<br/>JWT cookie session"]
    GUARD["Origin guard<br/>rate limits + validation"]
    INGEST["Repository ingestion<br/>versioned file swap"]
    ANALYZE["Static analysis<br/>Babel parser, ESLint, complexity"]
    ISSUES["Issue detection<br/>lint, complexity, tests, duplication"]
    EMBED["Chunk + embed<br/>batched Gemini embeddings"]
    ASK["RAG Ask<br/>vector search + Gemini"]
    DOCS["Docs generation<br/>6 grounded sections"]
    JOBS["Background jobs<br/>dedupe + stale-claim recovery"]
  end

  subgraph Data["Data and external services"]
    MONGO[("MongoDB Atlas")]
    VECTOR[("Atlas Vector Search<br/>vector_index - 768 dims, cosine")]
    GITHUB["GitHub REST API"]
    GEMINI["Gemini API"]
  end

  UI --> EDGE --> PROXY --> GUARD
  GUARD --> AUTH
  AUTH <--> GITHUB
  AUTH --> MONGO
  GUARD --> INGEST
  INGEST <--> GITHUB
  INGEST --> MONGO
  GUARD --> JOBS
  JOBS --> ANALYZE
  JOBS --> EMBED
  JOBS --> DOCS
  ANALYZE --> MONGO
  ANALYZE --> ISSUES --> MONGO
  EMBED <--> GEMINI
  EMBED --> MONGO
  GUARD --> ASK
  ASK <--> GEMINI
  ASK --> VECTOR
  VECTOR --- MONGO
  GUARD --> DOCS
  DOCS <--> GEMINI
  DOCS --> MONGO
```

### The Prepare flow

```mermaid
flowchart LR
  I["Ingest<br/>GitHub tree + blobs<br/>filter credential files, redact secrets"] --> P["Prepare<br/>one click"]
  P --> A["1. Analyze<br/>JS/TS parse, ESLint, complexity"]
  A --> D["2. Detect important issues<br/>lint, complexity, missing tests, dependency risk, duplication"]
  D --> E["3. Prepare Ask<br/>chunk JS/TS/Markdown, embed into Atlas"]
  E --> R["Overview, Ask, Issues<br/>Files, Graph, Docs"]
  A -. "failure" .-> X["Clear error + Retry"]
  D -. "failure" .-> X
  E -. "failure" .-> X
  X -. "resume failed step" .-> P
```

The browser only talks to one origin. In production, Vercel serves the SPA and rewrites `/api/*` and `/auth/*` to the Express service on Render. The API validates state-changing requests against `CLIENT_ORIGIN`, authenticates the JWT cookie, and talks to GitHub, Gemini, and MongoDB Atlas. Long-running analysis and embedding jobs run in the background and are polled by the client; an atomic claim prevents duplicate runs and startup recovery resets jobs orphaned by a restart.

## Tech stack

| Layer | Technology |
| --- | --- |
| Frontend | React 19, Vite, Tailwind CSS v4, React Flow + dagre, React Markdown |
| Backend | Node.js, Express 5, Mongoose, JWT cookie auth, Helmet, CORS |
| Static analysis | Babel parser, ESLint 10, custom complexity and dependency graph builders |
| AI / RAG | Google Gemini for Q&A, explanations, and docs; Gemini embeddings + Atlas Vector Search (768 dimensions, cosine) |
| Database | MongoDB Atlas |
| Deployment | Vercel (client) + Render (API), with Cloudflare in front of the API |

## Project structure

```text
codelens/
├── client/                 # React + Vite SPA
│   ├── src/components/     # Ask, Issues, Docs, Dashboard, Graph, Layout
│   ├── src/pages/          # Home, SelectRepository, MyRepositories, RepoDetail
│   └── vercel.json         # /api and /auth rewrites to Render
├── server/                 # Express API
│   ├── middleware/         # requireAuth, originGuard, errorHandler
│   ├── models/             # User, Repository, RepositoryFile, FileAnalysis, Issue, Chunk, ChatMessage, Documentation
│   ├── routes/             # auth.js, repos.js
│   ├── services/           # ingestion, parsing, analysis, embedding, retrieval, Gemini, redaction, prompt security, docs
│   └── test/               # Node test-runner suite
├── docs/screenshots/       # README screenshots
├── SPEC.md                 # Product specification
└── package.json            # Root dev scripts
```

## Local development

### Prerequisites

- Node.js 20+ and npm
- A MongoDB Atlas cluster with a Vector Search index (see below)
- A GitHub OAuth app and a Gemini API key

### Setup

```bash
npm run install:all
cp server/.env.example server/.env
```

Fill in `server/.env`:

| Variable | Notes |
| --- | --- |
| `MONGODB_URI` | Atlas connection string |
| `CLIENT_ORIGIN` | `http://localhost:5173` for local development |
| `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET` | From your GitHub OAuth app |
| `GITHUB_REDIRECT_URI` | `http://localhost:5000/auth/github/callback` locally |
| `GEMINI_API_KEY` | Used for chat, summaries, docs, and embeddings |
| `JWT_SECRET` | Long random signing secret |
| `ENCRYPTION_KEY` | Encrypts GitHub access tokens at rest; keep it stable after first login |
| `TRUST_PROXY_HOPS` | `0` for direct local runs; `3` in the current production chain |
| `MAX_REPO_FILES`, `MAX_REPO_SIZE_MB` | Ingestion guardrails (defaults: 1500 files, 50 MB) |

The client needs no environment file: `/api` and `/auth` are proxied to the backend by Vite locally and by Vercel rewrites in production.

Create an Atlas Vector Search index named **`vector_index`** on the `chunks` collection:

- field `embedding`, 768 dimensions, cosine similarity
- filter field `repositoryId` as `ObjectId`

### Run

```bash
npm run dev
```

- Client: <http://localhost:5173>
- API: <http://localhost:5000>
- Health check: <http://localhost:5000/api/health>

### Checks

```bash
npm test                    # server test suite
npm run lint                # client lint
npm run build --prefix client
```

## Deployment notes

- **Frontend (Vercel):** root `client`, build `npm run build`, output `dist`. Rewrites in `client/vercel.json` point `/api/*` and `/auth/*` at the Render service.
- **Backend (Render):** root `server`, start `npm start`. Set `NODE_ENV=production`, `CLIENT_ORIGIN=https://codelensapp.vercel.app`, and `TRUST_PROXY_HOPS=3` for the current browser → Cloudflare → Render chain. Never use `true`/unbounded proxy trust; that lets clients spoof `req.ip`.
- `CLIENT_ORIGIN` must be the exact browser-facing origin. If it is missing or wrong, the origin guard rejects `POST`/`PUT`/`PATCH`/`DELETE` requests such as ingest, Prepare, and Ask with `403`.
- Keep `ENCRYPTION_KEY` consistent across deploys, or stored GitHub tokens cannot be decrypted.

## Security and reliability

- **Secret handling:** credential/key files (`.npmrc`, `.env` except examples, key/cert files) are skipped during ingestion; detected secrets are redacted before storage, embedding, and doc generation.
- **Prompt boundaries:** untrusted repository content is wrapped in explicit `BEGIN`/`END` markers, and any marker text inside repository content is stripped before prompts are built.
- **Request origin guard:** state-changing requests require an `Origin` matching `CLIENT_ORIGIN`; safe methods are unaffected.
- **Generic client errors:** unexpected failures return safe messages while server logs keep the internal details.
- **Rate limits and quotas:** auth, lookup, ingest, Ask, explain, and docs routes are rate-limited; GitHub rate-limit responses share a backoff across in-flight calls; daily embedding quota exhaustion is surfaced clearly.
- **Job safety:** ingestion swaps file versions atomically, embedding/analysis jobs use claims and stale-run checks, and interrupted jobs are recovered on startup.
- **Bounded work:** blob fetches default to 5 concurrent requests; embeddings are batched with retry/backoff; repository file count and size are capped.

## Limitations

- **Static analysis supports JS/TS only.** Other files can be ingested and viewed, but repositories with no analyzed JS/TS files (for example HTML/CSS-only, SQL/BI, or README-only repositories) can be ingested yet cannot complete issue detection or documentation generation. Prepare stops at step 2 and shows the reason.
- **Redaction is pattern-based.** It reduces accidental exposure but is not a guarantee; never commit live secrets, and rotate any credential that may have been exposed.
- **AI output can be wrong.** RAG answers are limited to retrieved chunks, and generated docs should be reviewed before use.
- **Gemini free-tier limits apply.** Daily embedding quota resets at midnight Pacific Time.

## Status

Prompt E security hardening (S1, S2, S3, S8), the one-click Prepare flow, background job hardening, and live deployment verification are complete. Remaining audit items are low severity or informational.
