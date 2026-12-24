import type { Exception } from "../unattended-catch-guard.js";

export default [
  { fn: "loadRegistryOrStop", sites: ["catch rewraps"], kind: "ownedByAnotherAdr", reason: "the one point that loads the registry: this is where the stop is raised (ADR 0403 決定5)" },
] satisfies Exception[];
