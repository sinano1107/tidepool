import type { Exception } from "../unattended-catch-guard.js";

export default [
  { fn: "codexCommandThrough", sites: ["on error folds"], kind: "notMoved", ticket: 5087, reason: "a listener: swallows a write to a process that exited without reading; its exit code says the failure" },
  { fn: "checkCompatibility", sites: ["catch folds", "catch folds"], kind: "notMoved", ticket: 5087, reason: "folds a failed read" },
  { fn: "respondedTo", sites: ["catch folds"], kind: "answerOnly", reason: "only parsing the responses is inside: what does not parse has not answered yet" },
  { fn: "createCodexAppServerProbe", sites: ["catch folds", "catch folds"], kind: "notMoved", ticket: 5087, reason: "folds a failed read" },
] satisfies Exception[];
