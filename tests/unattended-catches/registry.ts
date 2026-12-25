import type { Exception } from "../unattended-catch-guard.js";

export default [
  { fn: "isUnresolvableAgentError", sites: ["read UnknownAgentError", "read InvalidAgentDefinitionError"], kind: "humanDoor", reason: "asked only by the queue reads of the human surfaces, by the answer that reads a task's authority, and by the verbs that read their task's profile (ADR 0224); the unattended processes hand the failure to the table" },
  { fn: "isIpLiteralHost", sites: ["catch folds"], kind: "answerOnly", reason: "only parsing the URL is inside: a host that does not parse is no IP literal" },
] satisfies Exception[];
