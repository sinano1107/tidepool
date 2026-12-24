import type { Exception } from "../unattended-catch-guard.js";

export default [
  { fn: "followingOpen", sites: ["catch folds"], kind: "notMoved", ticket: 5087, reason: "folds a failed read" },
  { fn: "checkoutFileReader", sites: ["catch folds"], kind: "notMoved", ticket: 5087, reason: "folds a failed read" },
] satisfies Exception[];
