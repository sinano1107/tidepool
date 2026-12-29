import type { Exception } from "../unattended-catch-guard.js";

export default [
  { fn: "createIssueStateLabelSync>add", sites: ["catch folds; rethrows"], kind: "answerOnly", reason: "a label the repo does not have is made and put on again (ADR 0546 決定9); the rest is rethrown" },
] satisfies Exception[];
