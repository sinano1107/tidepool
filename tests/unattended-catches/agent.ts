import type { Exception } from "../unattended-catch-guard.js";

export default [
  { fn: "resolveAgentOrQuarantine", sites: ["catch reads isUnresolvableAgentError"], kind: "notMoved", ticket: 5086, reason: "chooses a destination itself" },
] satisfies Exception[];
