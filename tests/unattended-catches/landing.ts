import type { Exception } from "../unattended-catch-guard.js";

export default [
  { fn: "prRootIdsWithUnpushedContentInWorkspace", sites: ["catch folds", "catch folds"], kind: "humanDoor", reason: "the door that deletes a workspace counts the roots it would lose" },
  { fn: "questionTip", sites: ["catch folds"], kind: "readAfterWrite", reason: "the auto-merge tick asks a merge question in the transaction that first takes the PR off the queue, and the question copies the tip; `FAILED_READS.questionTip` says what it counts" },
  { fn: "tryCheckMergeReferences", sites: ["catch folds"], kind: "readAfterWrite", reason: "the same transaction inspects the commits' references for the question; `FAILED_READS.questionReferences` says what it counts" },
  { fn: "checkMergeReferenceApproval", sites: ["catch folds"], kind: "humanDoor", reason: "the answer to a merge question" },
  { fn: "createLanding>commentCiRedFall", sites: ["catch rewraps"], kind: "typesAtSource", reason: "`gitHubSide` puts the remote side's type on gh's own failure of a comment the landing's scan posts, which other stages post with gh's own type" },
  { fn: "createLanding>converge", sites: [".catch folds"], kind: "conformsOutOfSight", reason: "the callers of this run get its rejection as it was thrown; the queue only waits for the run to end" },
  { fn: "createLanding>tick>processQueued", sites: ["catch folds"], kind: "conformsOutOfSight", reason: "`failedOn`, which the reads that answer with a failure share, hands it to the `autoMergeTick` stage" },
  { fn: "createLanding>recheckPrReads", sites: ["catch reads DeclaredRepoMismatchError, WorkspaceRepoMismatchError; hands over"], kind: "conformsOutOfSight", reason: "the recheck behind the question about a repo that gives no answer passes over the PRs whose repo disagrees, which have their own question, and hands the rest to the stage of the tick that reads the PR (ADR 0553 決定9・10)" },
  { fn: "createLanding>readPrForAnswer", sites: ["catch reads DeclaredRepoMismatchError, WorkspaceRepoMismatchError; rewraps; rethrows"], kind: "humanDoor", reason: "the answer to a merge question or to a PR promotion failure question reads the PR again (ADR 0265 決定4)" },
  { fn: "createLanding>observeMergeBeforeAnswer", sites: ["catch reads DeclaredRepoMismatchError, WorkspaceRepoMismatchError; folds; rethrows"], kind: "humanDoor", reason: "the answer that drops a root is accepted without a PR to read when the repo disagrees, and the answer that continues it in a new PR is refused (ADR 0555 決定7)" },
  { fn: "createLanding>observeAutoMergeOutcomes", sites: ["catch reads DeclaredRepoMismatchError; folds"], kind: "humanDoor", reason: "the answer to an agent's Quarantine (ADR 0217 決定5)" },
] satisfies Exception[];
