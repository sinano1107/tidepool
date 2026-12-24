import type { Exception } from "../unattended-catch-guard.js";

export default [
  { fn: "statsAsPresent", sites: ["catch folds; rewraps"], kind: "answerOnly", reason: "ENOENT means the folder is absent; the rest is thrown again with the folder named, and `checkCodexCapability` takes only the text (ADR 0358 決定4)" },
  { fn: "resolveCodexExecutable", sites: ["catch folds"], kind: "outsideStages", reason: "start-up: looks for the executable along PATH" },
  { fn: "createCodexWorkspaceCheck", sites: ["catch folds"], kind: "humanDoor", reason: "the answer to a containment Quarantine re-runs this check" },
  { fn: "CodexWorker.start", sites: ["catch folds; hands over"], kind: "conformsOutOfSight", reason: "returns first when the session is already over (#1973)" },
] satisfies Exception[];
