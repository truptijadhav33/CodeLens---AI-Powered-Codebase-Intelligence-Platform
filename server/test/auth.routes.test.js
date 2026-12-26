const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const cookieParser = require("cookie-parser");
const jwt = require("jsonwebtoken");

async function startAuthApp() {
  process.env.JWT_SECRET = "test-secret";
  process.env.NODE_ENV = "production";
  process.env.CLIENT_ORIGIN = "http://localhost:5173";
  process.env.GITHUB_CLIENT_ID = "gh-client";
  process.env.GITHUB_REDIRECT_URI = "http://localhost:5000/auth/github/callback";

  const paths = [
    "../lib/jwt",
    "../middleware/requireAuth",
    "../routes/auth",
    "../models/User",
  ].map((p) => require.resolve(p));
  for (const p of paths) delete require.cache[p];

  // Minimal User stub (route requires it; we won't hit DB-backed paths here).
  require.cache[require.resolve("../models/User")] = {
    id: require.resolve("../models/User"),
    filename: require.resolve("../models/User"),
    loaded: true,
    exports: { findById: async () => null, findOneAndUpdate: async () => null },
  };

  const authRoutes = require("../routes/auth");
  const app = express();
  app.use(cookieParser());
  app.use("/auth", authRoutes);

  const server = await new Promise((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  const { port } = server.address();
  return { server, baseUrl: `http://127.0.0.1:${port}` };
}

function getSetCookies(res) {
  // Node fetch provides getSetCookie() in Node 18+/22.
  if (typeof res.headers.getSetCookie === "function") return res.headers.getSetCookie();
  const v = res.headers.get("set-cookie");
  return v ? [v] : [];
}

test("GET /auth/github sets oauth_state cookie with secure attributes and redirects", async () => {
  const { server, baseUrl } = await startAuthApp();
  try {
    const res = await fetch(`${baseUrl}/auth/github`, { redirect: "manual" });
    assert.equal(res.status, 302);
    const location = res.headers.get("location");
    assert.ok(location.startsWith("https://github.com/login/oauth/authorize?"));
    const url = new URL(location);
    assert.equal(url.searchParams.get("client_id"), "gh-client");
    const state = url.searchParams.get("state");
    assert.ok(state && state.length >= 16);

    const cookies = getSetCookies(res);
    const stateCookie = cookies.find((c) => c.startsWith("oauth_state="));
    assert.ok(stateCookie, "oauth_state cookie should be set");
    assert.match(stateCookie, /HttpOnly/i);
    assert.match(stateCookie, /SameSite=Lax/i);
    assert.match(stateCookie, /;\s*Secure/i);
    assert.match(stateCookie, /Path=\//i);
    assert.match(stateCookie, /Max-Age=600/i);
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test("GET /auth/github/callback rejects missing/invalid state and clears oauth_state with same options", async () => {
  const { server, baseUrl } = await startAuthApp();
  try {
    const res = await fetch(`${baseUrl}/auth/github/callback?code=abc&state=wrong`, {
      redirect: "manual",
      headers: { cookie: "oauth_state=expected" },
    });
    assert.equal(res.status, 302);
    const location = res.headers.get("location");
    assert.ok(location.includes("error=invalid_oauth_state"));

    const cookies = getSetCookies(res);
    const cleared = cookies.find((c) => c.startsWith("oauth_state="));
    assert.ok(cleared, "oauth_state cookie should be cleared");
    assert.match(cleared, /HttpOnly/i);
    assert.match(cleared, /SameSite=Lax/i);
    assert.match(cleared, /;\s*Secure/i);
    assert.match(cleared, /Path=\//i);
    // Clearing should expire the cookie (Max-Age=0 or an Expires date in the past).
    assert.match(cleared, /Max-Age=0|Expires=Thu, 01 Jan 1970/i);
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test("auth routes are rate limited", async () => {
  process.env.JWT_SECRET = "test-secret";
  process.env.NODE_ENV = "production";
  const paths = ["../lib/jwt", "../middleware/requireAuth", "../routes/auth", "../models/User"].map((p) => require.resolve(p));
  for (const p of paths) delete require.cache[p];
  require.cache[require.resolve("../models/User")] = {
    id: require.resolve("../models/User"),
    filename: require.resolve("../models/User"),
    loaded: true,
    exports: { findById: async () => null },
  };
  const authRoutes = require("../routes/auth");
  const app = express();
  app.use(cookieParser());
  // Use a fresh router by reloading module; rate limiter is in-module (isolated by reload).
  app.use("/auth", authRoutes);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  try {
    let lastStatus = 200;
    for (let i = 0; i < 35; i++) {
      const res = await fetch(`${baseUrl}/auth/github`, { redirect: "manual" });
      lastStatus = res.status;
      if (lastStatus === 429) break;
    }
    assert.equal(lastStatus, 429);
  } finally {
    await new Promise((r) => server.close(r));
  }
});
