import type { Exception } from "../unattended-catch-guard.js";

export default [
  { fn: "readBelongingMark", sites: ["catch folds"], kind: "answerOnly", reason: "ENOENT and ENOTDIR mean no mark; the rest is rethrown" },
  { fn: "claimBelongingMark", sites: ["catch folds", "catch folds"], kind: "answerOnly", reason: "ENOENT and ENOTDIR mean no place to mark, EEXIST that another board marked it first; the rest is rethrown" },
] satisfies Exception[];
