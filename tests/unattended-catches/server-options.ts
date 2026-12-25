import type { Exception } from "../unattended-catch-guard.js";

export default [
  { fn: "bootWorkspace", sites: ["catch reads RegistryUnreadableError; rethrows"], kind: "outsideStages", reason: "start-up: an unreadable registry does not refuse it, and its stop is already raised (ADR 0052 決定4 / ADR 0403 決定5)" },
  { fn: "bootCandidates", sites: ["catch reads RegistryUnreadableError; rethrows"], kind: "outsideStages", reason: "start-up: an unreadable registry does not refuse it, and its stop is already raised (ADR 0052 決定4 / ADR 0403 決定5)" },
  { fn: "agentDefinitionFailureChecker", sites: ["catch reads InvalidAgentDefinitionError; rethrows"], kind: "humanDoor", reason: "the answer to an agent's Quarantine" },
] satisfies Exception[];
