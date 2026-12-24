import type { Exception } from "../unattended-catch-guard.js";

export default [
  { fn: "GitHubAuth.ensureToken", sites: ["catch rewraps"], kind: "notMoved", ticket: 5094, reason: "rewraps the failure" },
  { fn: "brokerBody", sites: [".catch folds"], kind: "notMoved", ticket: 5094, reason: "folds a failed read" },
  { fn: "originValue", sites: ["catch folds"], kind: "notMoved", ticket: 5094, reason: "folds a failed read" },
  { fn: "recordMatcher", sites: ["catch folds"], kind: "notMoved", ticket: 5094, reason: "folds a failed read" },
  { fn: "protectedHistory", sites: ["catch rewraps"], kind: "notMoved", ticket: 5094, reason: "rewraps the failure" },
  { fn: "runAuthedGit", sites: ["catch reads GitOutOfSpaceError, GitToolError; rewraps"], kind: "typesAtSource", reason: "restates a failed network git without its argv; the host's type and the missing cwd's keep theirs (ADR 0441 決定4)" },
  { fn: "tokenFileProblem", sites: ["catch folds", "catch folds"], kind: "outsideStages", reason: "start-up and the settings screen: words why the token file cannot be used" },
] satisfies Exception[];
