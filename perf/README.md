# Load tests (localhost only)

Mocking strategy: the harness boots the **real** `server/index.js` against an
in-memory MongoDB and only exercises read routes, which make no GitHub or
Gemini calls. Write routes (ingest/analyze/embed/ask/docs-generate) are
excluded until those services are injectable/stubbable — see the security &
performance report.

## autocannon (executed)

```bash
npm install --prefix perf autocannon@9.0.0
node perf/load-test.cjs                 # 10/50/100 connections, 8s per route
node perf/load-test.cjs --probe-only    # access-control / CORS / pagination probes
```

Seed: 200 files, 200 analyses, 1000 issues, 500 chunks, 100 chat messages.
Results are written to `perf/results.json`. autocannon v9 reports p90/p97.5/p99
(no p95 bucket), so p97.5 is used as the high-percentile figure.

## k6 (written, not executed here — k6 not installed)

```bash
node perf/load-test.cjs --seed-only     # prints BASE_URL / REPO_ID / COOKIE, stays up
k6 run -e VUS=10 -e REPO_ID=... -e COOKIE=... perf/k6.js
k6 run -e VUS=50 ... ; k6 run -e VUS=100 ...
```

`perf/k6.js` refuses any non-localhost `BASE_URL` and has thresholds
`http_req_failed rate<1%`, `p95<500ms`.
