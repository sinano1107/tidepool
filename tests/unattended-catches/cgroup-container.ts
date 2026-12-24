import type { Exception } from "../unattended-catch-guard.js";

export default [
  { fn: "moveBoardToLeaf", sites: ["catch folds; rethrows", "catch folds; rethrows"], kind: "answerOnly", reason: "ESRCH means the process ended and EBUSY means trying again; the rest, and EBUSY after the last attempt, is rethrown" },
  { fn: "listProcesses", sites: ["catch folds; rethrows", "catch folds"], kind: "agentVerb", reason: "the verb guard that looks up which session called reads the container's processes (ADR 0452 決定2)" },
] satisfies Exception[];
