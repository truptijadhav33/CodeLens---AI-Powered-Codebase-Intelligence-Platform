const { GitHubError } = require("../services/github");

const GITHUB_AUTH_EXPIRED = "GitHub authorization expired — sign in with GitHub again.";

// A revoked/expired OAuth token surfaces as GitHub 401 (or 403 "Bad credentials")
// from any GitHub API call. It is an expected user-actionable condition, not a
// server crash: return 401 with a clear re-login hint and avoid stack-trace noise.
function isGitHubAuthFailure(err) {
  if (!(err instanceof GitHubError)) return false;
  if (err.status === 401) return true;
  return err.status === 403 && /bad credentials/i.test(err.message || "");
}

function errorHandler(err, _req, res, _next) {
  if (isGitHubAuthFailure(err)) {
    console.warn(`[github] auth failure: ${err.message}`);
    return res.status(401).json({ error: GITHUB_AUTH_EXPIRED, code: "GITHUB_AUTH_EXPIRED" });
  }
  console.error("Unhandled error:", err);
  return res.status(500).json({ error: "Internal server error" });
}

module.exports = { errorHandler, isGitHubAuthFailure, GITHUB_AUTH_EXPIRED };
