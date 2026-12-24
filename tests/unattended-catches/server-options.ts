import type { Exception } from "../unattended-catch-guard.js";

export default [
  { fn: "agentsUsingHarnessesResolver", sites: ["catch reads InvalidAgentDefinitionError; rethrows"], kind: "notMoved", ticket: 5094, reason: "leaves out an agent whose definition does not stand and rethrows the rest" },
  { fn: "registryAvailabilityCheck", sites: ["catch reads RegistryUnreadableError; rethrows"], kind: "notMoved", ticket: 5094, reason: "the pickup gate and the registry answer read the raised stop as unavailable and rethrow the rest" },
  { fn: "bootWorkspace", sites: ["catch reads RegistryUnreadableError; rethrows"], kind: "outsideStages", reason: "start-up: an unreadable registry does not refuse it, and its stop is already raised (ADR 0052 決定4 / ADR 0403 決定5)" },
  { fn: "bootCandidates", sites: ["catch reads RegistryUnreadableError; rethrows"], kind: "outsideStages", reason: "start-up: an unreadable registry does not refuse it, and its stop is already raised (ADR 0052 決定4 / ADR 0403 決定5)" },
  { fn: "agentDefinitionFailureChecker", sites: ["catch reads InvalidAgentDefinitionError; rethrows"], kind: "humanDoor", reason: "the answer to an agent's Quarantine" },
] satisfies Exception[];
