import type { Exception } from "../unattended-catch-guard.js";

export default [
  { fn: "removeSessionDir", sites: ["catch folds"], kind: "notMoved", ticket: 5093, reason: "swallows the failure of a hand that must not stop its stage" },
  { fn: "closeUnclosedSessions", sites: ["catch folds"], kind: "notMoved", ticket: 5093, reason: "chooses a destination itself" },
  { fn: "streamExitFields", sites: ["catch folds"], kind: "notMoved", ticket: 5093, reason: "folds a failed read" },
  { fn: "readStderrTail", sites: ["catch folds"], kind: "notMoved", ticket: 5093, reason: "folds a failed read" },
  { fn: "removeTaskTemps", sites: ["catch folds", "catch folds"], kind: "notMoved", ticket: 5093, reason: "swallows the failure of a hand that must not stop its stage" },
] satisfies Exception[];
