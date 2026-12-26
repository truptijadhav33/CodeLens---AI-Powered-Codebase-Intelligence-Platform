const test = require("node:test");
const assert = require("node:assert/strict");
const {
  isLegacyPathIndex,
  findLegacyPathIndexes,
  hasVersionedIndex,
} = require("../scripts/dropLegacyRepositoryFilePathIndex");

test("isLegacyPathIndex matches only the exact (repositoryId, path) key", () => {
  assert.equal(isLegacyPathIndex({ name: "repositoryId_1_path_1", key: { repositoryId: 1, path: 1 }, unique: true }), true);
  assert.equal(isLegacyPathIndex({ name: "_id_", key: { _id: 1 } }), false);
  assert.equal(
    isLegacyPathIndex({ name: "repositoryId_1_ingestionVersion_1_path_1", key: { repositoryId: 1, ingestionVersion: 1, path: 1 }, unique: true }),
    false
  );
  assert.equal(isLegacyPathIndex({ name: "repositoryId_1", key: { repositoryId: 1 } }), false);
  assert.equal(isLegacyPathIndex(null), false);
  assert.equal(isLegacyPathIndex({}), false);
});

test("findLegacyPathIndexes and hasVersionedIndex classify a realistic index list", () => {
  const indexes = [
    { name: "_id_", key: { _id: 1 } },
    { name: "repositoryId_1_path_1", key: { repositoryId: 1, path: 1 }, unique: true },
    { name: "repositoryId_1_ingestionVersion_1_path_1", key: { repositoryId: 1, ingestionVersion: 1, path: 1 }, unique: true },
  ];
  assert.deepEqual(findLegacyPathIndexes(indexes).map((i) => i.name), ["repositoryId_1_path_1"]);
  assert.equal(hasVersionedIndex(indexes), true);
  assert.equal(hasVersionedIndex(indexes.slice(0, 2)), false);
});
