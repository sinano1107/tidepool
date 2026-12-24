import type { Exception } from "../unattended-catch-guard.js";

export default [
  { fn: "withheldSectionsPlan", sites: ["catch rewraps"], kind: "typesAtSource", reason: "puts the withheld sections' type on a declaration that is not YAML" },
  { fn: "declaredPaths", sites: ["catch folds"], kind: "notMoved", ticket: 5092, reason: "folds a failed read" },
] satisfies Exception[];
