import type { Exception } from "../unattended-catch-guard.js";

export default [
  { fn: "moonshotKeyAbsence", sites: ["catch folds"], kind: "notMoved", ticket: 5086, reason: "folds a failed read" },
  { fn: "readMoonshotApiKey", sites: ["catch folds"], kind: "typesAtSource", reason: "a key that cannot be read is thrown as the missing key's type below" },
  { fn: "checkClaudeCliVersion", sites: ["catch folds"], kind: "notMoved", ticket: 5086, reason: "folds a failed read" },
  { fn: "scanWorkspaceSkills", sites: ["catch folds"], kind: "notMoved", ticket: 5086, reason: "folds a failed read" },
  { fn: "withheldSkills", sites: ["catch folds"], kind: "notMoved", ticket: 5086, reason: "folds a failed read" },
  { fn: "scanCheckoutSubagentNames>walk", sites: ["catch folds", "catch folds", "catch folds"], kind: "notMoved", ticket: 5086, reason: "folds a failed read" },
  { fn: "scanCheckoutSubagentNames>walk", sites: ["catch folds"], kind: "answerOnly", reason: "only parsing the frontmatter is inside: what does not parse is noted" },
  { fn: "isDirInsideCheckout", sites: ["catch folds"], kind: "notMoved", ticket: 5086, reason: "folds a failed read" },
  { fn: "ClaudeCodeWorker.constructor", sites: ["catch reads RegistryUnreadableError; rethrows"], kind: "outsideStages", reason: "start-up: an unreadable registry does not refuse it, and its stop is already raised (ADR 0052 決定4 / ADR 0403 決定5)" },
  { fn: "ClaudeCodeWorker.start", sites: ["catch reads quarantineWorkspace; folds", "catch reads quarantineWorkspace; folds; rethrows", "catch reads RecordContainerError; folds"], kind: "notMoved", ticket: 5086, reason: "chooses a destination itself" },
  { fn: "ClaudeCodeWorker.start", sites: [".catch folds", ".catch folds"], kind: "notMoved", ticket: 5086, reason: "folds a failed read" },
  { fn: "ClaudeCodeWorker.launch", sites: ["on error folds"], kind: "notMoved", ticket: 5086, reason: "a listener: sends a failed spawn to spawn_failed itself (ADR 0118)" },
  { fn: "checkUsageThrough", sites: [".catch folds"], kind: "notMoved", ticket: 5086, reason: "folds a failed read" },
  { fn: "scrapeUsage>finish", sites: ["catch folds"], kind: "notMoved", ticket: 5086, reason: "swallows the failure of a hand that must not stop its stage" },
  { fn: "scrapeUsage", sites: [".catch folds"], kind: "notMoved", ticket: 5086, reason: "folds a failed read" },
] satisfies Exception[];
