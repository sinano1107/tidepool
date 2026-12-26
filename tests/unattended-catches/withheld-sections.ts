import type { Exception } from "../unattended-catch-guard.js";

export default [
  { fn: "withheldSectionsPlan", sites: ["catch rewraps"], kind: "typesAtSource", reason: "puts the withheld sections' type on a declaration that is not YAML" },
  { fn: "mismatchAt", sites: ["catch reads WithheldSectionsMismatchError; rethrows"], kind: "notAFamilyQuestion", reason: "turns this module's own refusal into the reason the completion gate names (ADR 0498 決定2); the rest is rethrown" },
] satisfies Exception[];
