import type { Exception } from "../unattended-catch-guard.js";

export default [
  { fn: "judgeIntakeInstructions>readInput", sites: ["catch reads GitToolError; rethrows"], kind: "notMoved", ticket: 5094, reason: "folds a family it picks itself and rethrows the rest" },
  { fn: "judgeIntakeInstructions>readInput", sites: ["catch reads GitToolError; rethrows"], kind: "notMoved", ticket: 5094, reason: "rewraps a family it picks itself and rethrows the rest" },
] satisfies Exception[];
