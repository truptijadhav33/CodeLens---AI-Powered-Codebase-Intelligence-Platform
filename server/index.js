require("dotenv").config();
const express = require("express");
const helmet = require("helmet");
const cors = require("cors");
const mongoose = require("mongoose");
const cookieParser = require("cookie-parser");
const mongoSanitize = require("express-mongo-sanitize");
const authRoutes = require("./routes/auth");
const repoRoutes = require("./routes/repos");
const { errorHandler } = require("./middleware/errorHandler");
const { recoverInterruptedJobs } = require("./services/jobRecovery");

const app = express();
const PORT = process.env.PORT || 5000;

// How many proxies to trust when deriving req.ip from X-Forwarded-For.
// Production chain: browser -> Cloudflare (edge + egress) -> Render (TLS
// proxy/LB) -> this app, i.e. 3 trusted hops (Render ::1, Render internal LB,
// Cloudflare egress). NEVER `true` (unbounded): any client-supplied
// X-Forwarded-For entries would then be trusted and req.ip spoofable, which
// would defeat the /auth IP rate limiter. Override only if your deployment
// chain changes (e.g. TRUST_PROXY_HOPS=0 for direct local runs).
const trustProxyHopsRaw = process.env.TRUST_PROXY_HOPS ?? "3";
const TRUST_PROXY_HOPS = Number.parseInt(trustProxyHopsRaw, 10);
if (!Number.isInteger(TRUST_PROXY_HOPS) || TRUST_PROXY_HOPS < 0 || TRUST_PROXY_HOPS > 5) {
  throw new Error(`TRUST_PROXY_HOPS must be an integer between 0 and 5, got: ${trustProxyHopsRaw}`);
}
app.set("trust proxy", TRUST_PROXY_HOPS);

app.use(helmet());
app.use(
  cors({
    origin: process.env.CLIENT_ORIGIN || "http://localhost:5173",
    credentials: true,
  })
);
app.use(express.json());
// Strip $ and . from incoming keys before they reach any query, blocking NoSQL
// operator injection through req.query / req.body / req.params. The library's
// built-in middleware reassigns req.query, which is read-only in Express 5, so
// use its sanitize() directly and mutate in place — identical effect.
app.use((req, _res, next) => {
  mongoSanitize.sanitize(req.body);
  mongoSanitize.sanitize(req.params);
  mongoSanitize.sanitize(req.query);
  next();
});
app.use(cookieParser());

// Belt-and-suspenders against CDN caching: since April 2026 Vercel may honor
// upstream cache-control on external-rewrite responses by default, and /api +
// /auth return per-user data. Set no-store authoritatively at the origin so
// correctness never depends on vercel.json staying configured exactly right.
app.use((req, res, next) => {
  if (req.path.startsWith("/api/") || req.path.startsWith("/auth/")) {
    res.setHeader("Cache-Control", "no-store");
  }
  next();
});

// TEMPORARY DIAGNOSTIC — remove after verifying production req.ip.
app.use((req, res, next) => {
  if (req.headers["x-codelens-diag"] === "2a248775067922febcad36e770367e66") {
    return res.json({
      ip: req.ip,
      xff: req.headers["x-forwarded-for"],
      remoteAddress: req.socket?.remoteAddress,
      trustProxyHops: TRUST_PROXY_HOPS,
      envTrustProxyHops: process.env.TRUST_PROXY_HOPS ?? null,
    });
  }
  next();
});

app.get("/api/health", (_req, res) => {
  res.json({ status: "ok" });
});

app.use("/auth", authRoutes);
app.use("/api/repos", repoRoutes);

app.use(errorHandler);

const MONGODB_URI = process.env.MONGODB_URI;

if (MONGODB_URI) {
  mongoose
    .connect(MONGODB_URI)
    .then(async () => {
      console.log("Connected to MongoDB");
      try {
        await recoverInterruptedJobs();
      } catch (err) {
        console.error("Job recovery error:", err.message);
      }
    })
    .catch((err) => console.error("MongoDB connection error:", err.message));
} else {
  console.warn("MONGODB_URI not set — skipping database connection");
}

app.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`);
});