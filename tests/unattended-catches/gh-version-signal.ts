import type { Exception } from "../unattended-catch-guard.js";

export default [
  { fn: "logAndSwallow", sites: ["catch folds"], kind: "notMoved", ticket: 5094, reason: "swallows the failure of a hand that must not stop its stage" },
  { fn: "withGhVersionQuarantine>get", sites: ["catch reads GhVersionError; rethrows"], kind: "ownedByAnotherAdr", reason: "the gh version gate: this is where the stop is raised (ADR 0402 決定3)" },
] satisfies Exception[];
