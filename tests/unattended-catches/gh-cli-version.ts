import type { Exception } from "../unattended-catch-guard.js";

export default [
  { fn: "ghRefusalText", sites: ["read GhVersionError"], kind: "humanDoor", reason: "the refusal text of the issue doors" },
  { fn: "assertGhVersion", sites: ["catch folds"], kind: "typesAtSource", reason: "a version that cannot be read is thrown as the gh version's type below (ADR 0402)" },
] satisfies Exception[];
