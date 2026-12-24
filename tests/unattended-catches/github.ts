import type { Exception } from "../unattended-catch-guard.js";

export default [
  { fn: "forkPrCredentialRefusal", sites: ["catch folds; rethrows"], kind: "notMoved", ticket: 5090, reason: "folds a failed read" },
  { fn: "parseJson", sites: ["catch folds"], kind: "answerOnly", reason: "only JSON.parse is inside: text that does not parse has no value" },
  { fn: "GhCliClient.constructor", sites: ["catch rewraps; rethrows"], kind: "notMoved", ticket: 5090, reason: "rewraps the failure" },
  { fn: "GhCliClient.spawn", sites: ["on error folds"], kind: "notMoved", ticket: 5090, reason: "a listener: swallows a write to a gh that exited without reading; its exit code says the failure" },
  { fn: "GhCliClient.spawn", sites: [".then rewraps; rethrows"], kind: "notMoved", ticket: 5090, reason: "rewraps the failure" },
  { fn: "GhCliClient.createPullRequest", sites: ["catch rewraps"], kind: "notMoved", ticket: 5090, reason: "rewraps the failure" },
  { fn: "GhCliClient.readPullRequest", sites: ["catch reads GhVersionError; folds; rethrows"], kind: "notMoved", ticket: 5090, reason: "folds a failed read" },
  { fn: "GhCliClient.readJobLog", sites: ["catch folds; rethrows"], kind: "answerOnly", reason: "gh's `log not found` means the job has no log; the rest is rethrown" },
  { fn: "GhCliClient.readIssueTexts", sites: ["catch rewraps; rethrows"], kind: "typesAtSource", reason: "puts the gone issue's type on gh's `could not resolve`; the rest is rethrown" },
  { fn: "GhCliClient.readRepositoryRole", sites: ["catch folds; rethrows"], kind: "answerOnly", reason: "gh's `is not a user` names the login; the rest is rethrown" },
  { fn: "GhCliClient.readDuplicateOf", sites: ["catch folds; rethrows"], kind: "agentVerb", reason: "the verb that views an issue" },
  { fn: "GhCliClient.addIssueComment", sites: ["catch rewraps; rethrows"], kind: "typesAtSource", reason: "puts the gone issue's type on gh's `could not resolve`; the rest is rethrown" },
  { fn: "GhCliClient.createIssue", sites: ["catch rewraps; rethrows"], kind: "agentVerb", reason: "the verb that creates an issue" },
  { fn: "GhCliClient.tokenRefusal", sites: ["catch folds"], kind: "notMoved", ticket: 5090, reason: "folds a failed read" },
] satisfies Exception[];
