import type { Exception } from "../unattended-catch-guard.js";

export default [
  { fn: "removeTree", sites: ["catch folds; rethrows"], kind: "answerOnly", reason: "EACCES and EPERM mean a mode to repair before a second try; the rest is rethrown (ADR 0486 決定3)" },
  { fn: "removeTree", sites: ["catch folds"], kind: "notMoved", ticket: 5094, reason: "swallows the failure of a hand that must not stop its stage" },
] satisfies Exception[];
