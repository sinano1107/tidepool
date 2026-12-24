import type { Exception } from "../unattended-catch-guard.js";

export default [
  { fn: "prRootIdsWithUnpushedContentInWorkspace", sites: ["catch folds", "catch folds"], kind: "humanDoor", reason: "the door that deletes a workspace counts the roots it would lose" },
  { fn: "questionTip", sites: ["catch folds"], kind: "readAfterWrite", reason: "the auto-merge tick asks a merge question in the transaction that first takes the PR off the queue, and the question copies the tip; `FAILED_READS.questionTip` says what it counts" },
  { fn: "tryCheckMergeReferences", sites: ["catch folds"], kind: "readAfterWrite", reason: "the same transaction inspects the commits' references for the question; `FAILED_READS.questionReferences` says what it counts" },
  { fn: "checkMergeReferenceApproval", sites: ["catch folds"], kind: "humanDoor", reason: "the answer to a merge question" },
  { fn: "createLanding>stopWriteTargets>placeQuarantine", sites: ["read quarantineWorkspace"], kind: "conformsOutOfSight", reason: "the execution of a destination, which the write-target pass's two catches hand the table" },
  { fn: "createLanding>converge", sites: [".catch folds"], kind: "conformsOutOfSight", reason: "the callers of this run get its rejection as it was thrown; the queue only waits for the run to end" },
  { fn: "createLanding>observePullRequestOutcome", sites: ["catch reads DeclaredRepoMismatchError, WorkspaceRepoMismatchError; rewraps; rethrows"], kind: "humanDoor", reason: "the answer to a merge question reads the PR again (ADR 0265 決定4)" },
  { fn: "createLanding>observeAutoMergeOutcomes", sites: ["catch reads DeclaredRepoMismatchError; folds"], kind: "humanDoor", reason: "the answer to an agent's Quarantine (ADR 0217 決定5)" },
] satisfies Exception[];
