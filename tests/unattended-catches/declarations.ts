import type { Exception } from "../unattended-catch-guard.js";

export default [
  { fn: "standingCommit", sites: ["catch folds", "catch folds"], kind: "readAfterWrite", reason: "a memory move or copy stamps its rows in the transaction that writes them; `FAILED_READS.standingCommit` says what they count" },
] satisfies Exception[];
