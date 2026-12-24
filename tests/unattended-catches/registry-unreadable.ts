import type { Exception } from "../unattended-catch-guard.js";

export default [
  { fn: "registryUnreadableOpen", sites: ["catch folds"], kind: "notMoved", ticket: 5094, reason: "folds a failed read" },
  { fn: "loadRegistryOrStop", sites: ["catch rewraps"], kind: "ownedByAnotherAdr", reason: "the one point that loads the registry: this is where the stop is raised (ADR 0403 決定5)" },
  { fn: "loadRegistryOrStop", sites: ["catch folds"], kind: "notMoved", ticket: 5094, reason: "swallows the failure of a hand that must not stop its stage" },
] satisfies Exception[];
