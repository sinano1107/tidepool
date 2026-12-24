import type { Exception } from "../unattended-catch-guard.js";

export default [
  { fn: "resolveAgentOrQuarantine", sites: ["catch reads isUnresolvableAgentError; rethrows"], kind: "notMoved", ticket: 5086, reason: "chooses a destination itself" },
] satisfies Exception[];
