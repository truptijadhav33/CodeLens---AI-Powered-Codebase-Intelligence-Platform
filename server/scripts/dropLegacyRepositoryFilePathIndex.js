// Drops the legacy unique index on RepositoryFile (repositoryId, path).
//
// Why: versioned ingestion stores the same path once per ingestionVersion.
// The old (repositoryId, path) unique index ignores version, so staging a
// new version of an existing path fails with a duplicate-key error until it
// is removed. The replacement index is
// (repositoryId, ingestionVersion, path) — see models/RepositoryFile.js.
//
// Safety:
// - Dry-run by default: prints what would be dropped and changes nothing.
//   Pass --apply to actually drop.
// - Creates/verifies the replacement index before dropping anything.
// - Only ever drops an index whose key is exactly { repositoryId: 1, path: 1 }
//   (never _id, and never the versioned index).
// - Idempotent: a no-op (exit 0) when the legacy index is already gone.
//
// Usage (from the server/ directory so dotenv picks up server/.env):
//   node scripts/dropLegacyRepositoryFilePathIndex.js           # dry-run
//   node scripts/dropLegacyRepositoryFilePathIndex.js --apply   # drop it

require("dotenv").config();
const mongoose = require("mongoose");
const RepositoryFile = require("../models/RepositoryFile");

const APPLY = process.argv.includes("--apply");
const COLLECTION = "repositoryfiles";
const VERSIONED_KEYS = ["repositoryId", "ingestionVersion", "path"];

// Pure helper (exported for tests): the legacy index is uniquely identified
// by its key pattern, regardless of its generated name.
function isLegacyPathIndex(index) {
  if (!index || !index.key) return false;
  const keys = Object.keys(index.key);
  return (
    keys.length === 2 &&
    keys[0] === "repositoryId" &&
    keys[1] === "path" &&
    index.key.repositoryId === 1 &&
    index.key.path === 1 &&
    !Object.prototype.hasOwnProperty.call(index.key, "ingestionVersion")
  );
}

function findLegacyPathIndexes(indexes) {
  return (indexes || []).filter(isLegacyPathIndex);
}

function hasVersionedIndex(indexes) {
  return (indexes || []).some((index) => {
    if (!index?.key) return false;
    const keys = Object.keys(index.key);
    return (
      keys.length === VERSIONED_KEYS.length &&
      VERSIONED_KEYS.every((k, i) => keys[i] === k && index.key[k] === 1)
    );
  });
}

async function main() {
  const MONGODB_URI = process.env.MONGODB_URI;
  if (!MONGODB_URI) {
    throw new Error("MONGODB_URI is not set in server/.env");
  }

  await mongoose.connect(MONGODB_URI);
  const collection = mongoose.connection.collection(COLLECTION);

  const before = await collection.indexes();
  const legacy = findLegacyPathIndexes(before);
  console.log(`Existing indexes on ${COLLECTION}:`);
  for (const idx of before) {
    console.log(`  - ${idx.name}: ${JSON.stringify(idx.key)}${idx.unique ? " (unique)" : ""}`);
  }

  if (legacy.length === 0) {
    console.log("No legacy (repositoryId, path) index found — nothing to do.");
    return;
  }

  if (!hasVersionedIndex(before)) {
    if (!APPLY) {
      console.log(
        "Dry-run: the versioned (repositoryId, ingestionVersion, path) index does not exist yet; " +
          "re-running with --apply will create it (via RepositoryFile.ensureIndexes) before dropping the legacy index."
      );
    } else {
      console.log("Creating the versioned (repositoryId, ingestionVersion, path) index first...");
      await RepositoryFile.ensureIndexes();
      const afterCreate = await collection.indexes();
      if (!hasVersionedIndex(afterCreate)) {
        throw new Error("Versioned index was not created; refusing to drop the legacy index.");
      }
    }
  }

  for (const idx of legacy) {
    if (!APPLY) {
      console.log(`Dry-run: would drop legacy index "${idx.name}" ${JSON.stringify(idx.key)}. Re-run with --apply to drop it.`);
    } else {
      console.log(`Dropping legacy index "${idx.name}" ${JSON.stringify(idx.key)}...`);
      await collection.dropIndex(idx.name);
      console.log(`Dropped "${idx.name}".`);
    }
  }

  if (APPLY) {
    const after = await collection.indexes();
    const remaining = findLegacyPathIndexes(after);
    if (remaining.length > 0) {
      throw new Error(`Legacy index still present after drop: ${remaining.map((i) => i.name).join(", ")}`);
    }
    console.log("Done. Legacy (repositoryId, path) index removed; versioned index is in place.");
  }
}

if (require.main === module) {
  main()
    .catch((err) => {
      console.error("Migration failed:", err.message);
      process.exitCode = 1;
    })
    .finally(async () => {
      await mongoose.disconnect().catch(() => {});
    });
}

module.exports = { isLegacyPathIndex, findLegacyPathIndexes, hasVersionedIndex };
