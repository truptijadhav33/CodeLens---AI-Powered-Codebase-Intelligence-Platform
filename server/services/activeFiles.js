const Repository = require("../models/Repository");

// Mongo filter matching only the active ingestion version of RepositoryFile docs.
// Version 0 is the legacy/pre-versioning version: documents written before
// versioning have no ingestionVersion field at all, so they must match too.
function activeVersionFilter(activeVersion) {
  const version = activeVersion ?? 0;
  if (version === 0) {
    return { $or: [{ ingestionVersion: 0 }, { ingestionVersion: { $exists: false } }] };
  }
  return { ingestionVersion: version };
}

async function resolveActiveVersion(repositoryId, activeVersion) {
  if (activeVersion !== undefined) return activeVersion ?? 0;
  const repo = await Repository.findById(repositoryId)
    .select({ activeIngestionVersion: 1 })
    .lean();
  return repo?.activeIngestionVersion ?? 0;
}

async function activeFileFilter(repositoryId, activeVersion) {
  const version = await resolveActiveVersion(repositoryId, activeVersion);
  return activeVersionFilter(version);
}

module.exports = { activeVersionFilter, resolveActiveVersion, activeFileFilter };
