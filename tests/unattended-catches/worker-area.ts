import type { Exception } from "../unattended-catch-guard.js";

export default [
  { fn: "workerArea>preflight", sites: ["catch folds"], kind: "notMoved", ticket: 5087, reason: "folds a failed read" },
  { fn: "workerArea>exhausted", sites: ["catch folds"], kind: "notMoved", ticket: 5087, reason: "folds a failed read" },
] satisfies Exception[];
