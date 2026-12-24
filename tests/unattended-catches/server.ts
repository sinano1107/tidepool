import type { Exception } from "../unattended-catch-guard.js";

export default [
  { fn: "startServer", sites: ["catch reads RegistryUnreadableError; rethrows"], kind: "outsideStages", reason: "start-up: an unreadable registry does not refuse it, and its stop is already raised (ADR 0052 決定4 / ADR 0403 決定5)" },
] satisfies Exception[];
