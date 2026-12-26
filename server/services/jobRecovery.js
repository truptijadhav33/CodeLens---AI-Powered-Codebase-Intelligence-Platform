const Repository = require("../models/Repository");

const INTERRUPTED_MESSAGE = "Interrupted by a server restart. Click Retry / Prepare to run it again.";

// In-memory background jobs (analysis, embedding) die with the process. On
// startup, mark any leftover "running" status as failed with an actionable
// message so a new POST can claim the job instead of being stuck at 409 forever.
async function recoverInterruptedJobs() {
  const [embedding, analysis] = await Promise.all([
    Repository.updateMany(
      { embeddingStatus: "embedding" },
      {
        $set: {
          embeddingStatus: "failed",
          embeddingError: `Embedding ${INTERRUPTED_MESSAGE}`,
          embeddingRunId: null,
        },
      }
    ),
    Repository.updateMany(
      { analysisStatus: "analyzing" },
      {
        $set: {
          analysisStatus: "failed",
          analysisError: `Analysis ${INTERRUPTED_MESSAGE}`,
        },
      }
    ),
  ]);

  if (embedding.modifiedCount || analysis.modifiedCount) {
    console.log(
      `[recovery] reset interrupted jobs: ${embedding.modifiedCount} embedding, ${analysis.modifiedCount} analysis`
    );
  }
  return { embedding: embedding.modifiedCount, analysis: analysis.modifiedCount };
}

module.exports = { recoverInterruptedJobs };
