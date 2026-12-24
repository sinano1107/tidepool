import type { Exception } from "../unattended-catch-guard.js";

export default [
  { fn: "afterOpenPredicates>check", sites: ["catch folds; rethrows"], kind: "answerOnly", reason: "git's exit 1 means an unborn HEAD; the rest is rethrown" },
  { fn: "branchExists", sites: ["catch folds; rethrows"], kind: "answerOnly", reason: "git's exit 1 means the branch does not exist; the rest is rethrown" },
  { fn: "assertOwnGitDirectory", sites: ["catch folds"], kind: "notMoved", ticket: 5085, reason: "folds a failed read" },
  { fn: "originUrl", sites: ["catch folds"], kind: "humanDoor", reason: "the doors that publish and register a workspace" },
  { fn: "safeRealpath", sites: ["catch folds"], kind: "notMoved", ticket: 5085, reason: "folds a failed read" },
] satisfies Exception[];
