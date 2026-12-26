const test = require("node:test");
const assert = require("node:assert/strict");
const express = require("express");
const mongoose = require("mongoose");
const path = require("node:path");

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

async function setup({ githubImpl }) {
  process.env.JWT_SECRET = "test-secret";
  process.env.ENCRYPTION_KEY = "test-encryption-key";
  process.env.NODE_ENV = "test";

  clearServerCache();
  stubModule(require.resolve("../middleware/requireAuth"), (req, _res, next) => {
    req.user = { _id: "507f1f77bcf86cd799439011", accessToken: "gho_testtoken", username: "tester" };
    next();
  });
  stubModule(require.resolve("../services/github"), githubImpl);

  const repoRoutes = require("../routes/repos");
  const { errorHandler } = require("../middleware/errorHandler");

  const app = express();
  app.use(express.json());
  app.use("/api/repos", repoRoutes);
  app.use(errorHandler);

  const server = await new Promise((resolve) => {
    const s = app.listen(0, "127.0.0.1", () => resolve(s));
  });
  return { server, baseUrl: `http://127.0.0.1:${server.address().port}` };
}

function githubError(status, message) {
  const { GitHubError } = require("../services/github");
  return new GitHubError(status, message);
}

test("expired GitHub token (401 Bad credentials) returns clean 401 with re-login hint", async (t) => {
  const { server, baseUrl } = await setup({
    githubImpl: {
      GitHubError: class GitHubError extends Error {
        constructor(status, message) {
          super(message);
          this.status = status;
        }
      },
      listRepos: async () => {
        throw githubError(401, "Bad credentials");
      },
    },
  });
  t.after(() => new Promise((r) => server.close(r)));

  const res = await fetch(`${baseUrl}/api/repos`);
  const data = await res.json();
  assert.equal(res.status, 401, JSON.stringify(data));
  assert.equal(data.code, "GITHUB_AUTH_EXPIRED");
  assert.match(data.error, /sign in with GitHub again/i);
});

test("GitHub 403 Bad credentials also maps to clean 401; other 403s stay generic 500", async (t) => {
  const githubImpl = {
    GitHubError: class GitHubError extends Error {
      constructor(status, message) {
        super(message);
        this.status = status;
      }
    },
    listRepos: async () => {
      throw githubError(403, "Bad credentials");
    },
  };
  const { server, baseUrl } = await setup({ githubImpl });
  t.after(() => new Promise((r) => server.close(r)));

  const res = await fetch(`${baseUrl}/api/repos`);
  const data = await res.json();
  assert.equal(res.status, 401, JSON.stringify(data));
  assert.equal(data.code, "GITHUB_AUTH_EXPIRED");

  githubImpl.listRepos = async () => {
    throw githubError(403, "Resource not accessible by integration");
  };
  const other = await fetch(`${baseUrl}/api/repos`);
  const otherData = await other.json();
  assert.equal(other.status, 500);
  assert.equal(otherData.error, "Internal server error");
});
