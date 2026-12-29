import type { Exception } from "../unattended-catch-guard.js";

export default [
  { fn: "parseJson", sites: ["catch folds"], kind: "answerOnly", reason: "only JSON.parse is inside: text that does not parse has no value" },
  { fn: "GhCliClient.constructor", sites: ["catch rewraps; rethrows"], kind: "typesAtSource", reason: "says that reading the version timed out; `assertGhVersion` puts the gh version's type on every failure of the read (ADR 0402)" },
  { fn: "GhCliClient.spawn", sites: ["catch rewraps; rethrows", ".then rewraps"], kind: "typesAtSource", reason: "puts `GhProcessError` on gh's own failure, where gh is started: a start the OS refuses, a non-zero exit, a timeout. A failure before the start is rethrown as it is" },
  { fn: "GhCliClient.createPullRequest", sites: ["catch rewraps"], kind: "typesAtSource", reason: "names the request that timed out or did not reach GitHub, where it is sent; it has no type yet (#5078)" },
  { fn: "GhCliClient.rerunFailedJobs", sites: ["catch rewraps; rethrows"], kind: "typesAtSource", reason: "puts the refusal's type on GitHub's answer that it will not rerun the run; the rest is rethrown" },
  { fn: "GhCliClient.readRunAttempt", sites: ["catch rewraps; rethrows"], kind: "typesAtSource", reason: "puts the refusal's type on GitHub's answer that it has no such run; the rest is rethrown" },
  { fn: "GhCliClient.readJobLog", sites: ["catch folds; rethrows"], kind: "answerOnly", reason: "gh's `log not found` means the job has no log; the rest is rethrown" },
  { fn: "GhCliClient.readIssueTexts", sites: ["catch rewraps; rethrows"], kind: "typesAtSource", reason: "puts the gone issue's type on gh's `could not resolve`; the rest is rethrown" },
  { fn: "GhCliClient.readRepositoryRole", sites: ["catch folds; rethrows"], kind: "answerOnly", reason: "gh's `is not a user` names the login; the rest is rethrown" },
  { fn: "GhCliClient.waitingOn", sites: ["catch rewraps; rethrows"], kind: "typesAtSource", reason: "puts the gone issue's type on gh's `could not resolve`; the rest is rethrown" },
  { fn: "GhCliClient.followDuplicate", sites: ["catch folds; rethrows"], kind: "answerOnly", reason: "only a missing node or denied duplicateOf field means an unreadable dependency (ADR 0528 決定6). Other GraphQL failures are rethrown" },
  { fn: "GhCliClient.readDuplicateOf", sites: ["catch folds; rethrows"], kind: "agentVerb", reason: "the verb that views an issue" },
  { fn: "GhCliClient.searchIssues", sites: [".catch rewraps; rethrows"], kind: "agentVerb", reason: "the verb that lists issues" },
  { fn: "GhCliClient.addIssueComment", sites: ["catch rewraps; rethrows"], kind: "typesAtSource", reason: "puts the gone issue's type on gh's `could not resolve`; the rest is rethrown" },
  { fn: "GhCliClient.createIssue", sites: ["catch rewraps; rethrows"], kind: "agentVerb", reason: "the verb that creates an issue" },
  { fn: "GhCliClient.changeIssueLabels", sites: ["catch rewraps; rethrows"], kind: "typesAtSource", reason: "puts the unknown label's and the gone issue's types on gh's answers; the rest is rethrown" },
  { fn: "GhCliClient.createLabel", sites: ["catch folds; rethrows"], kind: "answerOnly", reason: "gh's `already exists` means the repo has the label; the rest is rethrown" },
] satisfies Exception[];
