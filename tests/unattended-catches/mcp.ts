import type { Exception } from "../unattended-catch-guard.js";

export default [
  { fn: "attributedProfileOrQuarantine", sites: ["catch reads isUnresolvableAgentError; rethrows"], kind: "notMoved", ticket: 5094, reason: "reached by the verbs, and by the pickup through `surfacedGitHubOperations`: quarantines an unresolvable agent and rethrows the rest" },
  { fn: "hasRosterSection", sites: ["catch folds"], kind: "agentVerb", reason: "the listing of the tools" },
  { fn: "hasMemorySection", sites: ["catch folds"], kind: "agentVerb", reason: "the listing of the tools" },
  { fn: "surfacedGitHubOperations", sites: ["catch folds"], kind: "notMoved", ticket: 5094, reason: "reached by the verbs' listing, and by the pickup to tell whether an issue can be viewed: folds a failed read into no operations" },
  { fn: "runVerb", sites: ["catch folds; rethrows"], kind: "agentVerb", reason: "the shared body of the verbs" },
  { fn: "completionGatedPlace", sites: ["catch reads CheckoutUnreadableError, WorkerTreeGitTimeoutError, WorktreeStatusError, reclaimUnfixable; rewraps; rethrows"], kind: "agentVerb", reason: "the completion gate of the final verbs" },
  { fn: "reclaimUnfixable", sites: ["read CopyOverLimitError"], kind: "agentVerb", reason: "where a verb sends a failure its worker cannot fix (ADR 0424 決定2)" },
  { fn: "runCommitMemoryWrite", sites: ["catch reads CheckoutUnreadableError, WorkerTreeGitTimeoutError, reclaimUnfixable; rewraps; rethrows"], kind: "agentVerb", reason: "the verbs that write memory citing the task's commits" },
  { fn: "injectedMaterialOrReclaim", sites: ["catch reads reclaimUnfixable; rewraps"], kind: "agentVerb", reason: "a meta-review's verbs, when its material was not recorded (ADR 0424 決定2)" },
  { fn: "declarationsOrReclaim", sites: ["catch reads reclaimUnfixable; rewraps"], kind: "agentVerb", reason: "the verbs that read the declarations (ADR 0424 決定1・2)" },
  { fn: "registryReadOrReclaim", sites: ["catch reads reclaimUnfixable; rewraps"], kind: "agentVerb", reason: "the verbs that read the registry (ADR 0424 決定2)" },
  { fn: "runningProcesses", sites: ["catch reads reclaimUnfixable; rewraps"], kind: "agentVerb", reason: "the guard of the final verbs" },
  { fn: "runningSubagents", sites: ["catch reads reclaimUnfixable; rewraps"], kind: "agentVerb", reason: "the guard of the final verbs" },
  { fn: "finalVerbRegistrar>runReleasingVerb", sites: ["catch reads reclaimUnfixable; rewraps; rethrows"], kind: "agentVerb", reason: "the final verbs" },
  { fn: "assertChildrenKnown", sites: ["catch reads UnknownWorkspaceError; rethrows"], kind: "agentVerb", reason: "the verb that decomposes a task" },
  { fn: "buildMcpServer", sites: ["catch reads CheckoutUnreadableError, WorkerTreeGitTimeoutError, reclaimUnfixable; rewraps; rethrows", "catch reads CheckoutUnreadableError, WorkerTreeGitTimeoutError, WorktreeStatusError, reclaimUnfixable; rewraps; rethrows"], kind: "agentVerb", reason: "the verbs that pose an Interview and hand a conflict off" },
  { fn: "buildMcpServer>githubVerb", sites: ["catch reads reclaimUnfixable; rewraps; rethrows"], kind: "agentVerb", reason: "the GitHub verbs" },
  { fn: "registerRoutingMetaReviewVerbs", sites: ["catch reads reclaimUnfixable; rewraps; rethrows"], kind: "agentVerb", reason: "the routing meta-review's verbs" },
] satisfies Exception[];
