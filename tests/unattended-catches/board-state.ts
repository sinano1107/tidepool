import type { Exception } from "../unattended-catch-guard.js";

export default [
  { fn: "resolveForComparison", sites: ["catch folds"], kind: "notMoved", ticket: 5094, reason: "folds a failed read" },
] satisfies Exception[];
