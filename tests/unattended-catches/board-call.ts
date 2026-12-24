import type { Exception } from "../unattended-catch-guard.js";

export default [
  { fn: "createBoardCalls>inArea", sites: ["catch folds; rethrows"], kind: "notMoved", ticket: 5094, reason: "answers null when the place hit the allotment, and rethrows the rest" },
  { fn: "createBoardCalls>inArea", sites: ["catch folds"], kind: "notMoved", ticket: 5094, reason: "swallows the failure of a hand that must not stop its stage" },
  { fn: "createBoardCalls>call", sites: [".catch folds"], kind: "notMoved", ticket: 5094, reason: "folds a failed read of the CLI's version into a version that does not match (ADR 0186)" },
  { fn: "createBoardCalls>run", sites: [".catch folds; rethrows"], kind: "conformsOutOfSight", reason: "carries the reader's throw past the reclaim, and the caller gets it as it was thrown" },
  { fn: "createBoardCalls>run", sites: ["catch folds", "catch folds", "on error folds"], kind: "notMoved", ticket: 5094, reason: "a process that never spawned answers null" },
] satisfies Exception[];
