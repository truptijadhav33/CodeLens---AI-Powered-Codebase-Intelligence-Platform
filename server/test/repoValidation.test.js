const test = require("node:test");
const assert = require("node:assert/strict");
const { validateOwnerRepo } = require("../services/repoValidation");

test("validateOwnerRepo accepts valid owner/repo", () => {
  const out = validateOwnerRepo("octocat", "hello-world.js");
  assert.deepEqual(out, { owner: "octocat", repo: "hello-world.js" });
});

test("validateOwnerRepo trims input", () => {
  const out = validateOwnerRepo("  octo  ", "  repo  ");
  assert.deepEqual(out, { owner: "octo", repo: "repo" });
});

test("validateOwnerRepo rejects missing values", () => {
  assert.match(validateOwnerRepo("", "repo").error, /required/);
  assert.match(validateOwnerRepo("owner", "").error, /required/);
  assert.match(validateOwnerRepo(null, "repo").error, /strings/);
});

test("validateOwnerRepo rejects invalid owner", () => {
  assert.ok(validateOwnerRepo("-bad", "repo").error);
  assert.ok(validateOwnerRepo("bad owner", "repo").error);
  assert.ok(validateOwnerRepo("a".repeat(40), "repo").error);
});

test("validateOwnerRepo rejects invalid repo", () => {
  assert.ok(validateOwnerRepo("owner", "../evil").error);
  assert.ok(validateOwnerRepo("owner", ".hidden").error);
  assert.ok(validateOwnerRepo("owner", "bad..name").error);
  assert.ok(validateOwnerRepo("owner", "name.").error);
});
