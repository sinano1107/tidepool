import type { Exception } from "../unattended-catch-guard.js";

export default [
  { fn: "readMoonshotApiKey", sites: ["catch folds"], kind: "typesAtSource", reason: "a key that cannot be read is thrown as the missing key's type below" },
  { fn: "scanCheckoutSubagentNames>walk", sites: ["catch folds"], kind: "answerOnly", reason: "only parsing the frontmatter is inside: what does not parse is noted" },
  { fn: "ClaudeCodeWorker.constructor", sites: ["catch reads RegistryUnreadableError; rethrows"], kind: "outsideStages", reason: "start-up: an unreadable registry does not refuse it, and its stop is already raised (ADR 0052 決定4 / ADR 0403 決定5)" },
] satisfies Exception[];
