import type { Exception } from "../unattended-catch-guard.js";

export default [
  { fn: "sendInput", sites: ["on error folds"], kind: "notMoved", ticket: 5094, reason: "a listener: gives a failed write to the caller's callback" },
  { fn: "sendInput", sites: ["catch folds"], kind: "notMoved", ticket: 5094, reason: "gives a failed write to the caller's callback" },
] satisfies Exception[];
