import type { Exception } from "../unattended-catch-guard.js";

export default [
  { fn: "withGhVersionQuarantine>get", sites: ["catch reads GhVersionError; rethrows"], kind: "ownedByAnotherAdr", reason: "the gh version gate: this is where the stop is raised (ADR 0402 決定3)" },
] satisfies Exception[];
