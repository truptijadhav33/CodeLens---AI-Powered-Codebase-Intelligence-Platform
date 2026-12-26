// k6 load script — localhost ONLY.
//
// Prerequisites:
//   1. Start the harness DB+seed (perf/load-test.cjs --seed-only prints the
//      BASE_URL / REPO_ID / COOKIE to use), or seed your own local test DB.
//   2. k6 run -e VUS=10 perf/k6.js        (10, 50, 100 supported)
// Mocking: this script only hits read routes, which make no GitHub/Gemini
// calls. Do NOT point it at ingest/analyze/embed/ask.
import http from "k6/http";
import { check } from "k6";

const BASE_URL = __ENV.BASE_URL || "http://127.0.0.1:5055";
const REPO_ID = __ENV.REPO_ID || "";
const COOKIE = __ENV.COOKIE || "";
const VUS = Number(__ENV.VUS || 10);

if (!/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(BASE_URL)) {
  throw new Error(`Refusing to run against non-localhost BASE_URL: ${BASE_URL}`);
}
if (!REPO_ID || !COOKIE) {
  throw new Error("Set REPO_ID and COOKIE (see perf/load-test.cjs --seed-only output).");
}

export const options = {
  scenarios: {
    ramp: {
      executor: "constant-vus",
      vus: VUS,
      duration: __ENV.DURATION || "20s",
    },
  },
  thresholds: {
    http_req_failed: ["rate<0.01"],
    http_req_duration: ["p(95)<500"],
  },
};

const ROUTES = [
  `/api/repos/${REPO_ID}/dashboard`,
  `/api/repos/${REPO_ID}`,
  `/api/repos/${REPO_ID}/analysis`,
  `/api/repos/${REPO_ID}/graph`,
  `/api/repos/${REPO_ID}/issues?page=1&limit=50`,
  `/api/repos/${REPO_ID}/docs`,
  `/api/repos/${REPO_ID}/chat-history?limit=50`,
  `/api/repos/mine`,
  `/api/health`,
];

export default function () {
  for (const path of ROUTES) {
    const res = http.get(`${BASE_URL}${path}`, {
      headers: { Cookie },
      tags: { name: path.split("?")[0] },
    });
    check(res, { "status 200": (r) => r.status === 200 });
  }
}
