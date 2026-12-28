import type { Exception } from "../unattended-catch-guard.js";

export default [
  { fn: "loadRegistryForVerb", sites: ["catch rewraps"], kind: "ownedByAnotherAdr", reason: "names the failed load; an agent's verb reads through it without a stop, and `loadRegistryOrStop` raises the stop on what it throws (ADR 0442 決定1)" },
  { fn: "loadRegistryOrStop", sites: ["catch rewraps"], kind: "ownedByAnotherAdr", reason: "the one point that loads the registry: this is where the stop is raised (ADR 0403 決定5)" },
] satisfies Exception[];
