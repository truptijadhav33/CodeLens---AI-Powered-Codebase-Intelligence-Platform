const express = require("express");
const crypto = require("crypto");
const jwt = require("jsonwebtoken");
const User = require("../models/User");
const requireAuth = require("../middleware/requireAuth");
const { JWT_SECRET } = require("../lib/jwt");

const router = express.Router();

const CLIENT_ORIGIN = process.env.CLIENT_ORIGIN || "http://localhost:5173";
const REDIRECT_URI =
  process.env.GITHUB_REDIRECT_URI || "http://localhost:5000/auth/github/callback";
// repo -> read access to public + private repos. read:user NOT requested: the
// /user endpoint returns public fields (login, avatar_url, id) on any
// authenticated request, which is all CodeLens stores.
const GITHUB_SCOPE = "repo";

// Browsers talk to a single origin: /api and /auth are proxied by Vercel's
// rewrites to this backend in production, and by the Vite dev proxy locally.
// Same-origin means sameSite can stay "lax" (broadly compatible, no third-party
// cookie blocking). secure is still required in production (HTTPS only) but must
// be false in dev where the cookie is served over http or it gets dropped.
const IS_PRODUCTION = process.env.NODE_ENV === "production";

const OAUTH_STATE_COOKIE = "oauth_state";
const OAUTH_STATE_MAX_AGE_MS = 10 * 60 * 1000;

function oauthStateCookieOptions() {
  return {
    httpOnly: true,
    sameSite: "lax",
    secure: IS_PRODUCTION,
    maxAge: OAUTH_STATE_MAX_AGE_MS,
    path: "/",
  };
}

const AUTH_RATE_LIMIT = 30;
const AUTH_WINDOW_MS = 60 * 1000;
const authRateStore = new Map();

function checkAuthRateLimit(req) {
  const key = req.ip || req.socket?.remoteAddress || "unknown";
  const now = Date.now();
  const stamps = (authRateStore.get(key) || []).filter((t) => now - t < AUTH_WINDOW_MS);
  if (stamps.length >= AUTH_RATE_LIMIT) return false;
  stamps.push(now);
  authRateStore.set(key, stamps);
  return true;
}

function authRateLimit(req, res, next) {
  if (!checkAuthRateLimit(req)) {
    return res.status(429).json({ error: "Too many auth requests. Please wait." });
  }
  next();
}

// Rate limiting applies ONLY to the OAuth initiation/callback routes (the
// unauthenticated, abuse-prone surface). Authenticated routes (/me) and
// /logout are deliberately not covered by this IP limiter.

function setTokenCookie(res, token) {
  res.cookie("token", token, {
    httpOnly: true,
    sameSite: "lax",
    secure: IS_PRODUCTION,
    maxAge: 7 * 24 * 60 * 60 * 1000,
    path: "/",
  });
}

// Match the exact attributes used at set time, or clearing silently no-ops.
function clearTokenCookie(res) {
  res.clearCookie("token", {
    httpOnly: true,
    sameSite: "lax",
    secure: IS_PRODUCTION,
    path: "/",
  });
}

// Redirects to GitHub's OAuth authorize screen. A random `state` value is set as
// a short-lived cookie so the callback can reject cross-site request forgery.
router.get("/github", authRateLimit, (req, res) => {
  const state = crypto.randomBytes(16).toString("hex");

  res.cookie(OAUTH_STATE_COOKIE, state, oauthStateCookieOptions());

  const params = new URLSearchParams({
    client_id: process.env.GITHUB_CLIENT_ID,
    redirect_uri: REDIRECT_URI,
    scope: GITHUB_SCOPE,
    state,
  });

  res.redirect(`https://github.com/login/oauth/authorize?${params}`);
});

// GitHub redirects here after the user approves/denies. Exchanges the code for an
// access token, upserts the User, issues a JWT (httpOnly cookie), and returns the
// browser to the client.
router.get("/github/callback", authRateLimit, async (req, res) => {
  const { code, state } = req.query;
  const expectedState = req.cookies?.[OAUTH_STATE_COOKIE];
  // Clear with the exact same attributes used at set time, otherwise browsers can
  // silently ignore the clear and leave a stale state cookie behind.
  res.clearCookie(OAUTH_STATE_COOKIE, {
    ...oauthStateCookieOptions(),
    maxAge: undefined,
  });

  if (!code || !state || state !== expectedState) {
    console.error("GitHub OAuth state mismatch or missing code");
    return res.redirect(`${CLIENT_ORIGIN}?error=invalid_oauth_state`);
  }

  try {
    const tokenRes = await fetch("https://github.com/login/oauth/access_token", {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        client_id: process.env.GITHUB_CLIENT_ID,
        client_secret: process.env.GITHUB_CLIENT_SECRET,
        code,
        redirect_uri: REDIRECT_URI,
      }),
    });

    const tokenData = await tokenRes.json();
    if (!tokenRes.ok || tokenData.error) {
      throw new Error(tokenData.error_description || tokenData.error || "Token exchange failed");
    }

    const userRes = await fetch("https://api.github.com/user", {
      headers: {
        Authorization: `Bearer ${tokenData.access_token}`,
        Accept: "application/vnd.github+json",
        "User-Agent": "CodeLens",
      },
    });
    if (!userRes.ok) {
      throw new Error("Failed to fetch GitHub profile");
    }
    const ghUser = await userRes.json();

    const user = await User.findOneAndUpdate(
      { githubId: String(ghUser.id) },
      {
        $set: {
          username: ghUser.login,
          avatarUrl: ghUser.avatar_url,
          accessToken: tokenData.access_token,
        },
      },
      { upsert: true, returnDocument: "after", setDefaultsOnInsert: true }
    );

    const token = jwt.sign(
      {
        sub: user._id.toString(),
        githubId: user.githubId,
        username: user.username,
      },
      JWT_SECRET,
      { expiresIn: "7d" }
    );

    setTokenCookie(res, token);
    res.redirect(CLIENT_ORIGIN);
  } catch (err) {
    console.error("GitHub OAuth error:", err.message);
    res.redirect(`${CLIENT_ORIGIN}?error=oauth_failed`);
  }
});

// Protected — returns the logged-in user's profile if the JWT cookie is valid.
router.get("/me", requireAuth, (req, res) => {
  const { _id, githubId, username, avatarUrl, createdAt } = req.user;
  res.json({
    user: {
      id: _id.toString(),
      githubId,
      username,
      avatarUrl,
      createdAt,
    },
  });
});

router.post("/logout", (_req, res) => {
  clearTokenCookie(res);
  res.json({ ok: true });
});

module.exports = router;