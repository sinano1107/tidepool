import type { Exception } from "../unattended-catch-guard.js";

export default [
  { fn: "isUnresolvableAgentError", sites: ["read UnknownAgentError", "read InvalidAgentDefinitionError"], kind: "notMoved", ticket: 5096, reason: "the shared test for an unresolvable agent; it goes when the catches of #5085, #5086 and #5089 stop asking it, except for the human doors and the verbs" },
  { fn: "isIpLiteralHost", sites: ["catch folds"], kind: "answerOnly", reason: "only parsing the URL is inside: a host that does not parse is no IP literal" },
] satisfies Exception[];
