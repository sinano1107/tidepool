import type { Exception } from "../unattended-catch-guard.js";

export default [
  { fn: "withheldSectionsPlan", sites: ["catch rewraps"], kind: "typesAtSource", reason: "puts the withheld sections' type on a declaration that is not YAML" },
  { fn: "withheldSectionsMismatchAt", sites: ["catch reads WithheldSectionsMismatchError; rethrows"], kind: "notAFamilyQuestion", reason: "turns this module's own refusal into the reason the completion gate and pose_probe name (ADR 0498 決定2・3); the rest is rethrown" },
] satisfies Exception[];
