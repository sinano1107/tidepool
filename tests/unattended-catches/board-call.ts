import type { Exception } from "../unattended-catch-guard.js";

export default [
  { fn: "createBoardCalls>run", sites: [".catch folds; rethrows"], kind: "conformsOutOfSight", reason: "carries the reader's throw past the reclaim, and the caller gets it as it was thrown" },
] satisfies Exception[];
