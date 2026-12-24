import type { Exception } from "../unattended-catch-guard.js";

export default [
  { fn: "translateCodexSkills>under", sites: ["catch folds"], kind: "notMoved", ticket: 5086, reason: "folds a failed read" },
  { fn: "statsAsPresent", sites: ["catch folds; rewraps"], kind: "notMoved", ticket: 5086, reason: "folds a failed read and rewraps the rest" },
  { fn: "checkCodexCapability", sites: ["catch folds"], kind: "notMoved", ticket: 5086, reason: "folds a failed read" },
  { fn: "resolveCodexExecutable", sites: ["catch folds"], kind: "outsideStages", reason: "start-up: looks for the executable along PATH" },
  { fn: "createCodexWorkspaceCheck", sites: ["catch folds"], kind: "humanDoor", reason: "the answer to a containment Quarantine re-runs this check" },
  { fn: "recheckUsage", sites: ["catch folds"], kind: "notMoved", ticket: 5086, reason: "folds a failed read" },
  { fn: "CodexWorker.start", sites: [".catch reads RecordContainerError, raisedRegistryStop; folds", "catch folds", "catch reads NamedPlaceFetchError, quarantineWorkspace, raisedRegistryStop; folds; rethrows", "on error folds"], kind: "notMoved", ticket: 5086, reason: "chooses a destination itself" },
] satisfies Exception[];
