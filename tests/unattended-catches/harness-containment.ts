import type { Exception } from "../unattended-catch-guard.js";

export default [
  { fn: "startContainmentRechecks>recheck", sites: ["catch reads RegistryUnreadableError; rethrows"], kind: "outsideStages", reason: "the board's own re-check: an unreadable registry leaves the question open and the next re-check armed, and its stop is already raised (ADR 0537 決定4)" },
] satisfies Exception[];
